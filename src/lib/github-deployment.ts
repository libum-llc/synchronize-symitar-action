import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { context, getOctokit } from '@actions/github';
import {
  assertDirectoryType,
  compileFilePatterns,
  getLocalDirectoryPath,
  runSynchronizeDirectoryTask,
  type SynchronizeDirectoryTaskDependencies,
} from '@libum-llc/pipelines-core/synchronization';
import { getInput } from './utils';

function commitId(value: string | null) {
  if (!value || !/^[a-f0-9]{40}$/.test(value))
    throw new Error('Missing or invalid GitHub commit SHA');
  return value;
}

async function resolveDeployment(selector: string, token: string) {
  if (!token)
    throw new Error('github-token is required for pull-request deployments');
  const api = getOctokit(token);
  const repo = context.repo;
  const automatic = selector === 'auto';
  let number: number;
  if (automatic && context.eventName === 'push') {
    const matches = (
      await api.paginate(api.rest.repos.listPullRequestsAssociatedWithCommit, {
        ...repo,
        commit_sha: commitId(context.sha),
        per_page: 100,
      })
    ).filter(
      (pr) =>
        pr.merged_at &&
        pr.merge_commit_sha === context.sha &&
        'refs/heads/' + pr.base.ref === context.ref,
    );
    if (matches.length !== 1)
      throw new Error('Expected exactly one merged PR for the pushed commit');
    number = matches[0].number;
  } else if (
    automatic &&
    context.eventName === 'pull_request' &&
    context.payload.action === 'closed' &&
    context.payload.pull_request?.merged
  ) {
    number = context.payload.pull_request.number;
  } else if (
    !automatic &&
    /^[1-9]\d*$/.test(selector) &&
    Number.isSafeInteger(Number(selector))
  ) {
    number = Number(selector);
  } else
    throw new Error(
      'Use pull-request-id: auto on a merged PR or push, or provide a positive PR number',
    );

  const request = { ...repo, pull_number: number };
  const { data: pr } = await api.rest.pulls.get(request);
  if (
    !pr.merged ||
    pr.number !== number ||
    'refs/heads/' + pr.base.ref !== context.ref ||
    pr.base.repo.full_name.toLowerCase() !==
      [repo.owner, repo.repo].join('/').toLowerCase()
  )
    throw new Error(
      'Deploy a merged PR from its target branch in this repository',
    );
  const merged = commitId(pr.merge_commit_sha);
  if (automatic && merged !== context.sha)
    throw new Error('PR merge commit differs from the triggering commit');
  // The files API caps responses at 3,000 entries. Never deploy a partial list.
  if (pr.changed_files > 3000)
    throw new Error('PR exceeds the GitHub limit of 3,000 changed files');
  const files = await api.paginate(api.rest.pulls.listFiles, {
    ...request,
    per_page: 100,
  });
  if (
    files.length !== pr.changed_files ||
    new Set(files.map((file) => file.filename)).size !== files.length
  )
    throw new Error('Incomplete PR file list');
  return {
    id: number,
    merged,
    files,
    currentHead: async () =>
      commitId(
        (await api.rest.git.getRef({ ...repo, ref: 'heads/' + pr.base.ref }))
          .data.object.sha,
      ),
  };
}

// Read committed blobs without switching branches or running checkout filters.
function repository(cwd: string) {
  const git = (args: string[], input?: string) => {
    try {
      return execFileSync(
        'git',
        ['--no-replace-objects', '--literal-pathspecs', ...args],
        {
          cwd,
          input,
          maxBuffer: 128 * 1024 * 1024,
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
    } catch {
      throw new Error(
        `Cannot verify PR history or read Git objects (${args[0]}). Use actions/checkout with fetch-depth: 0 and refresh the checkout before deploying.`,
      );
    }
  };
  const tree = (revision: string, prefix: string) => {
    const entries = new Map<string, string>();
    const data = git(['ls-tree', '-z', revision, '--', prefix]);
    for (const line of new TextDecoder('utf-8', { fatal: true })
      .decode(data)
      .split('\0')) {
      if (!line) continue;
      const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/.exec(line);
      if (line.startsWith('040000 tree ')) continue;
      if (!match || !match[3].startsWith(prefix))
        throw new Error(
          'Only regular files are supported in a PR deployment directory',
        );
      entries.set(match[3].slice(prefix.length), match[2]);
    }
    return entries;
  };
  const extract = async (files: Map<string, string>, directory: string) => {
    const entries = [...files];
    for (let i = 0; i < entries.length; i += 64) {
      const batch = entries.slice(i, i + 64);
      const bytes = git(
        ['cat-file', '--batch'],
        batch.map(([, oid]) => oid + '\n').join(''),
      );
      let offset = 0;
      for (const [name, oid] of batch) {
        const end = bytes.indexOf(10, offset);
        const header = bytes.toString('ascii', offset, end).split(' ');
        const size = Number(header[2]);
        offset = end + 1;
        if (
          end < 0 ||
          header[0] !== oid ||
          header[1] !== 'blob' ||
          !Number.isSafeInteger(size) ||
          size < 0 ||
          bytes[offset + size] !== 10
        )
          throw new Error('Incomplete Git blob in PR snapshot');
        await writeFile(
          path.join(directory, name),
          bytes.subarray(offset, offset + size),
          { flag: 'wx' },
        );
        offset += size + 1;
      }
    }
  };
  return { git, tree, extract };
}

export async function runDeployment(
  deps: SynchronizeDirectoryTaskDependencies,
) {
  const scope = getInput('deploymentScope', false) || 'directory';
  const selector = getInput('pullRequestId', false) || 'auto';
  if (scope === 'directory' && selector === 'auto')
    return runSynchronizeDirectoryTask(deps);
  if (scope !== 'pull-request')
    throw new Error(
      'Use deployment-scope: pull-request with a PR number, or directory without a PR number',
    );
  const config = deps.loadConfig();
  if (config.syncMode !== 'push')
    throw new Error('PR deployments require sync-mode: push');
  const type = getInput('directoryType', true);
  assertDirectoryType(type);
  const directory = path.posix.normalize(
    getLocalDirectoryPath(
      type,
      getInput('localDirectoryPath', false),
      config.repoConfig.inputs,
    ),
  );
  if (directory === '.' || directory === './')
    throw new Error('PR deployments require a repository subdirectory');
  const prefix = directory.endsWith('/') ? directory : directory + '/';
  const pr = await resolveDeployment(selector, getInput('githubToken', true));
  const { git, tree, extract } = repository(config.workspacePath);
  const after = tree(pr.merged, prefix);
  const preserved = compileFilePatterns(config.preserveServerFiles);
  const selected = new Set<string>();
  for (const file of pr.files) {
    if (!file.filename.startsWith(prefix)) continue;
    const name = file.filename.slice(prefix.length);
    if (name.includes('/')) continue;
    if (file.status === 'removed') {
      deps.task.info(
        'Skipping removed path ' +
          file.filename +
          '. Push never deletes host files.',
      );
      continue;
    }
    if (!after.has(name))
      throw new Error('Missing merged file: ' + file.filename);
    if (!preserved(name)) selected.add(name);
  }
  deps.task.info(
    'PR #' +
      pr.id +
      ' at ' +
      pr.merged +
      ': ' +
      selected.size +
      ' eligible file(s) in ' +
      prefix,
  );
  const root = await mkdtemp(path.join(config.tempDirectory, 'poweron-pr-'));
  try {
    const assertCurrent = async () => {
      const head = await pr.currentHead();
      git(['merge-base', '--is-ancestor', pr.merged, head]);
      const current = tree(head, prefix);
      const stale = [...selected].filter(
        (name) => current.get(name) !== after.get(name),
      );
      if (stale.length)
        throw new Error(
          `Stale deployment blocked for PR #${pr.id}. Changed or removed on the target branch: ${stale.join(', ')}`,
        );
    };
    await assertCurrent();
    const destination = path.join(root, prefix);
    await mkdir(destination, { recursive: true });
    // Validation and dependent reinstalls need unchanged PowerOn includes.
    const staged = new Map<string, string>();
    const seen = new Set<string>();
    for (const [name, oid] of after) {
      if (!selected.has(name) && type !== 'powerOns') continue;
      if (
        /[\\/:*?\x00-\x1f]/.test(name) ||
        /[. ]$/.test(name) ||
        seen.has(name.toLowerCase())
      )
        throw new Error(`Unsafe or ambiguous PR filename: ${name}`);
      seen.add(name.toLowerCase());
      staged.set(name, oid);
    }
    await extract(staged, destination);
    return await runSynchronizeDirectoryTask({
      ...deps,
      loadConfig: () => ({
        ...config,
        sourceAbsolutePath: root,
        pushScope: { files: selected, assertCurrent },
      }),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
