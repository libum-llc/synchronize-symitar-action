import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { context, getOctokit } from '@actions/github';
import {
  runSynchronizeDirectoryTask,
  type SynchronizeDirectoryTaskDependencies,
} from '@libum-llc/pipelines-core/synchronization';
import { runDeployment } from '../github-deployment';
import { getInput } from '../utils';

jest.mock('@actions/github', () => ({
  context: { repo: { owner: 'example', repo: 'demo' } },
  getOctokit: jest.fn(),
}));
jest.mock('../utils', () => ({ getInput: jest.fn() }));
jest.mock('@libum-llc/pipelines-core/synchronization', () => ({
  ...jest.requireActual('@libum-llc/pipelines-core/synchronization'),
  runSynchronizeDirectoryTask: jest.fn(),
}));

const runner = jest.mocked(runSynchronizeDirectoryTask);
const files = [
  { filename: 'src/INC', status: 'modified' },
  { filename: 'src/OLD', status: 'removed' },
  { filename: 'src/KEEP', status: 'added' },
  { filename: 'other/OUT', status: 'added' },
];
let root: string, merged: string, unrelated: string, newer: string;
const inputs: Record<string, string> = {
  directoryType: 'powerOns',
  localDirectoryPath: 'src',
  githubToken: 'token',
};
const deps = {
  task: { info: jest.fn() },
  loadConfig: () => ({
    syncMode: 'push',
    workspacePath: root,
    tempDirectory: root,
    repoConfig: { inputs: {} },
    preserveServerFiles: ['KEEP'],
  }),
} as unknown as SynchronizeDirectoryTaskDependencies;
const getRef = jest.fn(),
  get = jest.fn(),
  paginate = jest.fn();
beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'pr-test-'));
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  mkdirSync(path.join(root, 'src'));
  function commit(value: string, file = 'INC') {
    writeFileSync(path.join(root, 'src', file), value);
    git('add', 'src');
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      value,
    );
    return git('rev-parse', 'HEAD');
  }
  writeFileSync(path.join(root, 'src/PARENT'), 'parent');
  writeFileSync(path.join(root, 'src/KEEP'), 'keep');
  merged = commit('merged');
  unrelated = commit('unrelated', 'OTHER');
  newer = commit('newer');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

beforeEach(() => {
  Object.assign(context, {
    eventName: 'workflow_dispatch',
    ref: 'refs/heads/main',
    sha: newer,
    payload: {},
  });
  Object.assign(inputs, {
    directoryType: 'powerOns',
    githubToken: 'token',
    deploymentScope: 'pull-request',
    pullRequestId: '7',
  });
  jest.mocked(getInput).mockImplementation((name) => inputs[name] || '');
  const pr = {
    number: 7,
    merged: true,
    merged_at: 'today',
    base: { ref: 'main', repo: { full_name: 'example/demo' } },
    merge_commit_sha: merged,
    changed_files: files.length,
  };
  get.mockResolvedValue({ data: pr });
  getRef.mockResolvedValue({ data: { object: { sha: merged } } });
  paginate.mockImplementation(async (method) =>
    method === 'files' ? files : [pr],
  );
  jest.mocked(getOctokit).mockReturnValue({
    rest: {
      pulls: { get, listFiles: 'files' },
      repos: { listPullRequestsAssociatedWithCommit: 'associated' },
      git: { getRef },
    },
    paginate,
  } as unknown as ReturnType<typeof getOctokit>);
  runner.mockResolvedValue('done');
});
it.each(['workflow_dispatch', 'push', 'pull_request'])(
  'uses merged bytes and limits uploads on %s',
  async (eventName) => {
    if (eventName !== 'workflow_dispatch') {
      inputs.pullRequestId = 'auto';
      Object.assign(context, {
        eventName,
        sha: merged,
        payload: {
          action: 'closed',
          pull_request: { number: 7, merged: true },
        },
      });
    }
    let snapshot = '';
    runner.mockImplementationOnce(async (d) => {
      const cfg = d.loadConfig();
      snapshot = cfg.sourceAbsolutePath;
      expect(cfg.pushScope?.files).toEqual(new Set(['INC']));
      expect(readFileSync(path.join(snapshot, 'src/INC'), 'utf8')).toBe(
        'merged',
      );
      expect(readFileSync(path.join(snapshot, 'src/PARENT'), 'utf8')).toBe(
        'parent',
      );
      await cfg.pushScope!.assertCurrent();
      return 'done';
    });
    await expect(runDeployment(deps)).resolves.toBe('done');
    expect(getRef).toHaveBeenCalledTimes(2);
    expect(existsSync(snapshot)).toBe(false);
  },
);
it('blocks a stale selection before connecting', async () => {
  getRef.mockResolvedValueOnce({ data: { object: { sha: newer } } });
  await expect(runDeployment(deps)).rejects.toThrow('Stale deployment');
  expect(runner).not.toHaveBeenCalled();
});
it('rechecks before mutation and cleans up on failure', async () => {
  let snapshot = '';
  runner.mockImplementationOnce(async (d) => {
    const cfg = d.loadConfig();
    snapshot = cfg.sourceAbsolutePath;
    getRef.mockResolvedValueOnce({ data: { object: { sha: newer } } });
    await cfg.pushScope!.assertCurrent();
    return 'unexpected';
  });
  await expect(runDeployment(deps)).rejects.toThrow('Stale deployment');
  expect(existsSync(snapshot)).toBe(false);
});
it('rejects partial GitHub results', async () => {
  paginate.mockResolvedValueOnce(files.slice(1));
  await expect(runDeployment(deps)).rejects.toThrow('Incomplete');
  expect(runner).not.toHaveBeenCalled();
});
it('rejects unmerged PRs', async () => {
  get.mockResolvedValueOnce({ data: { merged: false } });
  await expect(runDeployment(deps)).rejects.toThrow('merged PR');
});
it('rejects a different target branch', async () => {
  Object.assign(context, { ref: 'refs/heads/test' });
  await expect(runDeployment(deps)).rejects.toThrow('target branch');
});
it('does not fall back to directory deployment', async () => {
  inputs.deploymentScope = 'directory';
  await expect(runDeployment(deps)).rejects.toThrow('deployment-scope');
  inputs.deploymentScope = 'pull-request';
  inputs.pullRequestId = 'auto';
  await expect(runDeployment(deps)).rejects.toThrow('positive PR number');
  Object.assign(context, { eventName: 'push' });
  paginate.mockResolvedValueOnce([]);
  await expect(runDeployment(deps)).rejects.toThrow('exactly one');
  expect(runner).not.toHaveBeenCalled();
});
it('rejects mirror mode', async () => {
  await expect(
    runDeployment({
      ...deps,
      loadConfig: () => ({
        ...deps.loadConfig(),
        syncMode: 'mirror' as ReturnType<typeof deps.loadConfig>['syncMode'],
      }),
    }),
  ).rejects.toThrow('sync-mode: push');
});

it('allows unrelated target updates and stages only selected letter files', async () => {
  inputs.directoryType = 'letterFiles';
  getRef.mockResolvedValue({ data: { object: { sha: unrelated } } });
  runner.mockImplementationOnce(async (d) => {
    const cfg = d.loadConfig();
    expect(cfg.pushScope?.files).toEqual(new Set(['INC']));
    expect(existsSync(path.join(cfg.sourceAbsolutePath, 'src/PARENT'))).toBe(
      false,
    );
    expect(existsSync(path.join(cfg.sourceAbsolutePath, 'src/KEEP'))).toBe(
      false,
    );
    await cfg.pushScope!.assertCurrent();
    return 'done';
  });
  await expect(runDeployment(deps)).resolves.toBe('done');
});
it('rejects a missing token before contacting GitHub', async () => {
  inputs.githubToken = '';
  await expect(runDeployment(deps)).rejects.toThrow('github-token');
  expect(getOctokit).not.toHaveBeenCalled();
});
