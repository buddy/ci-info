import fs from "node:fs/promises";
import { gitExec } from "./exec.js";
import {
  CI,
  CiInfo,
  IBuddyCiInfo,
  ICircleCiInfo,
  ICustomCiInfo,
  IGithubActionCiInfo,
  REF_TYPE,
} from "./types.js";
import {
  ERR_BASE_BRANCH_NOT_DEFINED,
  ERR_COMMIT_DETAILS_NOT_AVAILABLE,
  ERR_GETTING_BASE_COMMIT,
  ERR_GETTING_BRANCH_NAME,
  ERR_GETTING_COMMIT_HASH,
  ERR_GITHUB_EVENT_PATH_NOT_FOUND,
  ERR_HEAD_BRANCH_NOT_DEFINED,
  ERR_INVALID_BRANCH_NAME,
  ERR_INVALID_COMMIT_HASH,
  ERR_MISSING_FILE_WITH_HEAD_COMMIT,
  ERR_MISSING_HEAD_COMMIT_IN_FILE,
  ERR_READING_FILE_WITH_HEAD_COMMIT,
  TXT_CI_INFO,
} from "./texts.js";

export { CI } from "./types.js";
export type {
  CiInfo,
  IBuddyCiInfo,
  ICircleCiInfo,
  ICustomCiInfo,
  IGithubActionCiInfo,
} from "./types.js";

async function getGithubPullRequestCommit(
  logger?: (message: string) => unknown,
) {
  const payloadPath = process.env.GITHUB_EVENT_PATH;
  if (!payloadPath) {
    logger?.(ERR_GITHUB_EVENT_PATH_NOT_FOUND);
    return process.env.GITHUB_SHA;
  }
  try {
    await fs.access(payloadPath);
  } catch (error) {
    logger?.(
      ERR_MISSING_FILE_WITH_HEAD_COMMIT(payloadPath, JSON.stringify(error)),
    );
    return process.env.GITHUB_SHA;
  }

  let payload;
  try {
    const payloadFile = await fs.readFile(payloadPath);
    payload = JSON.parse(payloadFile.toString());
  } catch (error) {
    logger?.(
      ERR_READING_FILE_WITH_HEAD_COMMIT(payloadPath, JSON.stringify(error)),
    );
    return process.env.GITHUB_SHA;
  }

  if (!payload?.pull_request) {
    logger?.(ERR_MISSING_HEAD_COMMIT_IN_FILE);
    return process.env.GITHUB_SHA;
  }

  return payload.pull_request.head.sha;
}

export async function getBranchNameWithGit({
  optional,
  logger,
}: {
  optional?: boolean;
  logger?: (message: string) => unknown;
} = {}) {
  let branch = "";
  try {
    branch = await gitExec(["rev-parse", "--abbrev-ref", "HEAD"]);
  } catch (error) {
    if (!optional) {
      logger?.(ERR_GETTING_BRANCH_NAME(JSON.stringify(error)));
    }
  }
  branch = branch.trim();
  if (!branch) {
    if (!optional) {
      logger?.(ERR_INVALID_BRANCH_NAME);
    }
    return;
  }

  return branch?.trim();
}

export async function getCommitHashWithGit({
  optional,
  logger,
}: {
  optional?: boolean;
  logger?: (message: string) => unknown;
}) {
  let commit = "";
  try {
    commit = await gitExec(["rev-parse", "--verify", "HEAD"]);
  } catch (error) {
    if (!optional) {
      logger?.(ERR_GETTING_COMMIT_HASH(JSON.stringify(error)));
    }
  }
  commit = commit.trim();
  if (!commit || commit.length !== 40) {
    if (!optional) {
      logger?.(ERR_INVALID_COMMIT_HASH(commit));
    }
    return;
  }

  return commit;
}

async function getBaseCommitWithGit(
  baseBranch: string | undefined,
  headBranch?: string,
  requiredOriginPrefix?: boolean,
  logger?: (message: string) => unknown,
) {
  if (!baseBranch) {
    logger?.(ERR_BASE_BRANCH_NOT_DEFINED);
    return;
  }
  if (!headBranch) {
    logger?.(ERR_HEAD_BRANCH_NOT_DEFINED);
    return;
  }

  let commit = "";
  try {
    const preparedBranch =
      requiredOriginPrefix && !headBranch.includes("origin/")
        ? `origin/${headBranch}`
        : headBranch;
    const preparedBaseBranch =
      requiredOriginPrefix && !baseBranch.includes("origin/")
        ? `origin/${baseBranch}`
        : baseBranch;

    commit = await gitExec(["merge-base", preparedBranch, preparedBaseBranch]);
  } catch (error) {
    logger?.(
      ERR_GETTING_BASE_COMMIT(baseBranch, headBranch, JSON.stringify(error)),
    );
  }
  commit = commit.trim();
  if (!commit || commit.length !== 40) {
    logger?.(ERR_INVALID_COMMIT_HASH(commit));
    return;
  }

  return commit;
}

async function getCommitDetailsWithGit({
  commitHash,
  optionalGit,
  logger,
}: {
  commitHash?: string;
  optionalGit?: boolean;
  logger?: (message: string) => unknown;
} = {}) {
  if (!commitHash) return;

  try {
    const commitDetails = await gitExec([
      "show",
      "--no-patch",
      "--pretty=%an%n%ae%n%ct%n%B",
      commitHash,
    ]);

    const [authorName, authorEmail, authorDate, message] =
      commitDetails.split("\n");
    const authorDateNumber = Number(authorDate);

    return {
      authorName,
      authorEmail,
      authorDate: Number.isNaN(authorDateNumber) ? undefined : authorDateNumber,
      message,
    };
  } catch (error) {
    if (optionalGit) {
      logger?.(ERR_COMMIT_DETAILS_NOT_AVAILABLE(JSON.stringify(error)));
    } else {
      throw new Error(ERR_COMMIT_DETAILS_NOT_AVAILABLE(JSON.stringify(error)));
    }
  }
}

export async function getCiAndGitInfo({
  baseBranch,
  skipBaseCommitDiscovery,
  skipCommitDetails,
  optionalGit,
  logger,
}: {
  baseBranch?: string;
  skipBaseCommitDiscovery?: boolean;
  skipCommitDetails?: boolean;
  // If false, errors related to git commands will throw exceptions
  optionalGit?: boolean;
  logger?: (message: string) => unknown;
} = {}): Promise<CiInfo> {
  const isBuddy = process.env.BUDDY === "true";
  const isGithubAction = process.env.GITHUB_ACTIONS === "true";
  const isCircleCI = process.env.CIRCLECI === "true";

  const forcedTag = process.env.BUDDY_TAG;
  const forcedBranch = process.env.BUDDY_BRANCH;
  const forcedCommit = process.env.BUDDY_COMMIT;
  const forcedBaseCommit = process.env.BUDDY_BASE_COMMIT;
  const forcedBaseBranch = process.env.BUDDY_BASE_BRANCH;

  const withoutBaseCommit = baseBranch === undefined || skipBaseCommitDiscovery;

  if (isBuddy) {
    const pullRequestNumber = Number(process.env.BUDDY_RUN_PR_NO);
    const isPR = !!pullRequestNumber;

    const branch =
      forcedBranch ||
      (isPR
        ? process.env.BUDDY_RUN_PR_HEAD_BRANCH
        : process.env.BUDDY_RUN_BRANCH);
    const tag = forcedTag || process.env.BUDDY_RUN_TAG;
    const commit = forcedCommit || process.env.BUDDY_RUN_COMMIT;

    let baseCommit: string | undefined = forcedBaseCommit;
    if (!withoutBaseCommit && !baseCommit) {
      baseCommit = isPR
        ? await getBaseCommitWithGit(baseBranch, branch, true)
        : undefined;
    }

    const invokerId = Number(process.env.BUDDY_TRIGGERING_ACTOR_ID);
    const pipelineId = Number(process.env.BUDDY_PIPELINE_ID);
    const actionId = Number(process.env.BUDDY_ACTION_ID);

    const executionId = process.env.BUDDY_RUN_HASH;
    const actionExecutionId = process.env.BUDDY_ACTION_RUN_HASH;
    const refType = process.env.BUDDY_RUN_REF_TYPE as REF_TYPE;
    const refName = process.env.BUDDY_RUN_REF_NAME;

    return {
      ci: CI.BUDDY,
      refType,
      refName,
      branch,
      tag,
      pullRequestNumber: isPR ? pullRequestNumber : undefined,
      commit,
      baseBranch: forcedBaseBranch,
      baseCommit,
      pipelineName: process.env.BUDDY_PIPELINE_NAME,
      pipelineId: Number.isNaN(pipelineId) ? undefined : pipelineId,
      actionId: Number.isNaN(actionId) ? undefined : actionId,
      executionId,
      actionExecutionId,
      invokerId: Number.isNaN(invokerId) ? undefined : invokerId,
      ...(!skipCommitDetails && {
        commitDetails: await getCommitDetailsWithGit({
          commitHash: commit,
          optionalGit,
          logger,
        }),
      }),
    } satisfies IBuddyCiInfo;
  }

  if (isGithubAction) {
    const isPR = process.env.GITHUB_EVENT_NAME === "pull_request";
    const isTag = process.env.GITHUB_REF_TYPE === "tag";

    const refName = process.env.GITHUB_REF_NAME;

    const pullRequestNumber =
      isPR && process.env.GITHUB_REF
        ? Number(process.env.GITHUB_REF.split("/", 3)[2])
        : undefined;

    const branch =
      forcedBranch || (isPR ? process.env.GITHUB_HEAD_REF : refName);

    const tag = forcedTag || (isTag ? refName : undefined);
    const commit =
      forcedCommit ||
      (isPR
        ? await getGithubPullRequestCommit(logger)
        : process.env.GITHUB_SHA);

    let baseCommit: string | undefined = forcedBaseCommit;
    if (!withoutBaseCommit && !baseCommit) {
      baseCommit = isPR
        ? await getBaseCommitWithGit(baseBranch, branch, true)
        : undefined;
    }

    const refType = (() => {
      const githubRefType = process.env.GITHUB_REF_TYPE?.toUpperCase();
      if (githubRefType === REF_TYPE.BRANCH) return REF_TYPE.BRANCH;
      if (githubRefType === REF_TYPE.TAG) return REF_TYPE.TAG;
      if (isPR) return REF_TYPE.PULL_REQUEST;
      return REF_TYPE.WILDCARD;
    })();

    return {
      ci: CI.GITHUB_ACTION,
      refType,
      refName,
      branch,
      tag,
      pullRequestNumber,
      commit,
      baseBranch: forcedBaseBranch,
      baseCommit,
      ...(!skipCommitDetails && {
        commitDetails: await getCommitDetailsWithGit({
          commitHash: commit,
          optionalGit,
          logger,
        }),
      }),
      executionUrl: `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`,
    } satisfies IGithubActionCiInfo;
  }

  if (isCircleCI) {
    const isPR = process.env.CIRCLE_PULL_REQUEST;
    const pullRequestNumber = isPR
      ? Number(process.env.CIRCLE_PR_NUMBER)
      : undefined;

    const branch = forcedBranch || process.env.CIRCLE_BRANCH;
    const tag = forcedTag || process.env.CIRCLE_TAG;
    const commit = forcedCommit || process.env.CIRCLE_SHA1;

    let baseCommit: string | undefined = forcedBaseCommit;
    if (!withoutBaseCommit && !baseCommit) {
      baseCommit = isPR
        ? await getBaseCommitWithGit(baseBranch, branch, true)
        : undefined;
    }

    const refType = (() => {
      if (isPR) return REF_TYPE.PULL_REQUEST;
      if (branch) return REF_TYPE.BRANCH;
      if (tag) return REF_TYPE.TAG;
      return REF_TYPE.WILDCARD;
    })();

    const refName = (() => {
      if (branch) return branch;
      if (tag) return tag;
    })();

    return {
      ci: CI.CIRCLE_CI,
      refType,
      refName,
      branch,
      tag,
      pullRequestNumber,
      commit,
      baseBranch: forcedBaseBranch,
      baseCommit,
      ...(!skipCommitDetails && {
        commitDetails: await getCommitDetailsWithGit({
          commitHash: commit,
          optionalGit,
          logger,
        }),
      }),
      executionUrl: `${process.env.CIRCLE_BUILD_URL}`,
    } satisfies ICircleCiInfo;
  }

  const branch =
    forcedBranch ||
    (await getBranchNameWithGit({ optional: withoutBaseCommit, logger }));
  const commit =
    forcedCommit ||
    (await getCommitHashWithGit({ optional: withoutBaseCommit, logger }));

  const refType = (() => {
    if (branch) return REF_TYPE.BRANCH;
    return REF_TYPE.WILDCARD;
  })();

  const refName = branch || undefined;

  let baseCommit: string | undefined = forcedBaseCommit;
  if (!withoutBaseCommit && !baseCommit) {
    baseCommit = branch && branch !== baseBranch
      ? await getBaseCommitWithGit(baseBranch, branch)
      : undefined;
  }

  return {
    ci: CI.NONE,
    refType,
    refName,
    branch,
    commit,
    baseBranch: forcedBaseBranch,
    baseCommit,
    ...(!skipCommitDetails && {
      commitDetails: await getCommitDetailsWithGit({
        commitHash: commit,
        optionalGit,
        logger,
      }),
    }),
  } satisfies ICustomCiInfo;
}

export function formattedCiInfo(ciInfo: CiInfo) {
  return TXT_CI_INFO(ciInfo);
}
