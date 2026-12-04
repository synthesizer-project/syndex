/**
 * Telling a maintainer that something is waiting.
 *
 * The portal has no mail sender, and a queue nobody is told about is a queue
 * nobody empties: the count in the header only works for a reviewer who
 * happens to open the portal. An issue on the repository reaches the people
 * who already watch it, through notifications they already have set up.
 *
 * Every call here is advisory. Opening an issue must never decide whether a
 * request succeeded, so failures are logged and swallowed, and the caller
 * hands this to `ctx.waitUntil` rather than awaiting it: a contributor's
 * submission does not become slower or fail because GitHub is having an
 * afternoon.
 *
 * Nothing written here includes an email address. The issue is visible to
 * everyone who can see the repository, which is a wider audience than the
 * reviewer the address was given to; a GitHub login identifies the person
 * well enough for a maintainer to find them in the portal.
 */

/** Where the issues these notices become are filed. */
const API = "https://api.github.com";

/**
 * The line that says where to go, and who it will work for.
 *
 * An issue on the repository is read by everyone who can see the repository,
 * which is a wider group than the people who can act on it. Somebody without
 * the role does not reach a broken link -- the portal tells them what role
 * the page needs -- but being told that after following a link reads like a
 * fault, so the link says who it is for before it is followed.
 *
 * @param {string} origin Where the portal is being served from.
 * @param {number | null} submissionId The submission to open, or the queue.
 * @returns {string[]} Lines to append to an issue body.
 */
function reviewFooter(origin, submissionId = null) {
  return [
    submissionId === null
      ? `[Open the review queue](${origin}/syndex/review)`
      : `[Review this submission](${origin}/syndex/review/${submissionId})`,
    "",
    "_That page needs the reviewer role. If you do not have it, it will say",
    "so rather than showing you the page._",
  ];
}

/** GitHub requires a User-Agent, and rejects requests without one. */
const USER_AGENT = "syndex-portal";

/**
 * Whether issues can be opened at all.
 *
 * @param {object} env Worker bindings and secrets.
 * @returns {boolean} Whether the repository and token are configured.
 */
function notificationsConfigured(env) {
  return Boolean(env.GITHUB_ISSUE_REPO && env.GITHUB_ISSUE_TOKEN);
}

/**
 * One request to the repository's part of the GitHub API.
 *
 * @param {object} env Worker bindings and secrets.
 * @param {string} path Below `/repos/OWNER/NAME`.
 * @param {object} [init] Method and JSON body, when not a GET.
 * @returns {Promise<Response>} GitHub's answer.
 */
function github(env, path, { method = "GET", body } = {}) {
  return fetch(`${API}/repos/${env.GITHUB_ISSUE_REPO}${path}`, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${env.GITHUB_ISSUE_TOKEN}`,
      "content-type": "application/json",
      "user-agent": USER_AGENT,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/**
 * Open one issue, or quietly do nothing.
 *
 * @param {object} env Worker bindings and secrets.
 * @param {string} title The issue title.
 * @param {string} body The issue body, in Markdown.
 * @param {string[]} labels Labels to apply, if they exist on the repository.
 * @returns {Promise<void>} Resolves whether or not the issue was created.
 */
async function openIssue(env, title, body, labels = []) {
  if (!notificationsConfigured(env)) {
    return;
  }

  try {
    const response = await github(env, "/issues", {
      method: "POST",
      body: { title, body, labels },
    });
    if (!response.ok) {
      console.error(
        JSON.stringify({
          message: "Could not open a notification issue",
          status: response.status,
          title,
        }),
      );
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        message: "Could not reach GitHub to open a notification issue",
        error: error instanceof Error ? error.message : String(error),
        title,
      }),
    );
  }
}

/**
 * Say that somebody has asked for submit access.
 *
 * @param {object} env Worker bindings and secrets.
 * @param {string} origin Where the portal is being served from.
 * @param {object} user The account that asked.
 * @param {string} note What they said about what they want to contribute.
 * @returns {Promise<void>} Resolves whether or not the issue was created.
 */
export function notifyAccessRequest(env, origin, user, note) {
  return openIssue(
    env,
    `Access requested: @${user.login}`,
    [
      `@${user.login} has asked for submit access to the data catalogue.`,
      "",
      "They said:",
      "",
      // Quoted so that a note containing Markdown cannot restructure the
      // issue around it. A quote still notifies anybody it names, though, and
      // this is posted with the project's token: the zero-width space keeps
      // the text readable and stops it being a mention.
      note
        .replace(/@/g, "@\u200b")
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n"),
      "",
      ...reviewFooter(origin),
      "",
      "Closing this issue does not grant anything.",
    ].join("\n"),
    ["access-request"],
  );
}

/**
 * Say that a submission's file has arrived and is waiting to be read.
 *
 * @param {object} env Worker bindings and secrets.
 * @param {string} origin Where the portal is being served from.
 * @param {object} submission The submission row.
 * @returns {Promise<void>} Resolves whether or not the issue was created.
 */
export function notifySubmission(env, origin, submission) {
  return openIssue(
    env,
    submissionIssueTitle(submission),
    [
      `**${submission.display_name}** has been submitted for review.`,
      "",
      `- catalogue name: \`${submission.name}\``,
      `- data type: ${submission.data_type ?? "not yet categorised"}`,
      `- size: ${submission.uploaded_size_bytes ?? "not yet uploaded"} bytes`,
      "",
      "The file itself is in the submissions bucket and is not attached here.",
      "",
      ...reviewFooter(origin, submission.submission_id),
    ].join("\n"),
    ["submission"],
  );
}

/**
 * The title a submission's issue is opened under, and found again by.
 *
 * @param {object} submission The submission row.
 * @returns {string} The issue title.
 */
function submissionIssueTitle(submission) {
  return `Submission waiting: ${submission.name}`;
}

/**
 * Close the issue that announced a submission, once nothing is waiting.
 *
 * Found by its title among the open submission issues rather than by a
 * stored number: the issue is opened after the response is sent, and an
 * issue opened by hand under the same title is waiting for the same thing.
 * Published submissions are closed by the workflow that publishes them; this
 * is for the ones that never reach it.
 *
 * The comment says what happened and nothing more. The reviewer's note is
 * written to the contributor, and the repository is read by more people.
 *
 * @param {object} env Worker bindings and secrets.
 * @param {object} submission The submission row.
 * @param {string} comment Why it is being closed.
 * @returns {Promise<void>} Resolves whether or not anything was closed.
 */
export async function closeSubmissionIssue(env, submission, comment) {
  if (!notificationsConfigured(env)) {
    return;
  }

  const title = submissionIssueTitle(submission);
  try {
    // ponytail: first 100 open submission issues only; page through if the
    // queue of announced-but-undecided submissions ever grows past that.
    const listed = await github(
      env,
      "/issues?labels=submission&state=open&per_page=100",
    );
    if (!listed.ok) {
      throw new Error(`listing issues answered ${listed.status}`);
    }
    const matches = (await listed.json()).filter(
      (issue) => issue.title === title && !issue.pull_request,
    );
    for (const { number } of matches) {
      await github(env, `/issues/${number}/comments`, {
        method: "POST",
        body: { body: comment },
      });
      const closed = await github(env, `/issues/${number}`, {
        method: "PATCH",
        body: { state: "closed", state_reason: "not_planned" },
      });
      if (!closed.ok) {
        throw new Error(`closing #${number} answered ${closed.status}`);
      }
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        message: "Could not close a submission's issue",
        error: error instanceof Error ? error.message : String(error),
        title,
      }),
    );
  }
}
