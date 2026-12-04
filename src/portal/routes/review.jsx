/** @jsxRuntime automatic */
/** @jsxImportSource hono/jsx */

/**
 * Reviewing: the queue, deciding a submission, and granting access.
 *
 * Both halves of a reviewer's job, together because they are the same queue
 * -- a person waiting for access is as much a thing to attend to as a file
 * waiting to be read, and the review page shows them side by side.
 *
 * Approving a submission asks a GitHub Actions run to publish it; see
 * `data/publication.js`.
 */

import { Hono } from "hono";

import { BASE } from "../base.js";
import { endSessions } from "../data/auth.js";
import { closeSubmissionIssue } from "../data/notify.js";
import { tabCounts } from "../data/catalogue.js";
import {
  STALE_AFTER_MS,
  publicationPossible,
  requestPublication,
} from "../data/publication.js";
import { duplicateOf } from "../data/validation.js";
import { ACCOUNTS_SHOWN, Accounts } from "../pages/people.jsx";
import {
  PreviousSubmissions,
  Review,
  SubmissionReview,
} from "../pages/review.jsx";
import { NotFound } from "../pages/refusals.jsx";
import { page, requireRole } from "./respond.jsx";

/** The routes this module contributes, mounted by `app.jsx`. */
export const routes = new Hono();

// The review queue was guarded by one shared username and password, which
// said that somebody with the credential was reviewing and never which
// somebody. Roles replace it: a decision is now attributable, and granting or
// withdrawing the ability to make one does not mean telling everybody a new
// password.
routes.use("/review", requireRole("reviewer"));
routes.use("/review/*", requireRole("reviewer"));

/**
 * Everything the review queue shows, gathered the same way however it is
 * reached.
 *
 * A decision re-renders the queue, so both routes need the identical set; a
 * helper is what stops them drifting apart when one gains a column.
 *
 * Only what is waiting is fetched in full. Settled submissions are counted
 * and the last few named, because the queue is a way in to the things that
 * need deciding and the rest is a page of its own.
 *
 * @param {import("hono").Context} c Request context.
 * @returns {Promise<object>} Counts, what is waiting, and who is waiting.
 */
async function reviewState(c) {
  const [counts, submissions, decided, people, accounts] = await Promise.all([
    tabCounts(c.env.DB),
    // Only those with a file. A submission registered and then abandoned is
    // not something a reviewer can do anything about, and a queue that fills
    // with them is one nobody trusts to be a list of work. The contributor
    // still sees theirs, marked as having sent nothing.
    c.env.DB.prepare(
      `SELECT s.*,
              EXISTS (SELECT 1 FROM files f WHERE f.sha256 = s.sha256)
                AS duplicate
       FROM submissions s
       WHERE s.state = 'pending' AND s.uploaded_at IS NOT NULL
       ORDER BY s.submitted_at LIMIT 100`,
    ).all(),
    c.env.DB.prepare(
      `SELECT submission_id, name, state, reviewed_at FROM submissions
       WHERE state != 'pending' ORDER BY reviewed_at DESC LIMIT 5`,
    ).all(),
    // Everyone waiting, and the first page of everyone who holds a role. The
    // queue is the point of this page, so the account list is cut short here
    // and continues on one of its own rather than pushing the queue down.
    //
    // Those waiting are counted apart from those shown for reference: one
    // limit over both meant an eleventh request pushed the twelfth, and every
    // account after it, off the only page a reviewer looks at.
    c.env.DB.prepare(
      `SELECT * FROM (
         SELECT user_id, login, name, role, created_at, access_requested_at,
                access_request_note
         FROM users WHERE access_requested_at IS NOT NULL
         ORDER BY access_requested_at, login LIMIT 200)
       UNION ALL
       SELECT * FROM (
         SELECT user_id, login, name, role, created_at, access_requested_at,
                access_request_note
         FROM users
         WHERE access_requested_at IS NULL AND role != 'pending'
         ORDER BY login LIMIT ?)`,
    )
      .bind(ACCOUNTS_SHOWN + 1)
      .all(),
    // Split by outcome rather than totalled. "Nine decided" says how busy the
    // queue has been; "seven approved, two rejected" says what happens to a
    // submission, which is the thing anybody looking at this wants to know.
    c.env.DB.prepare(
      `SELECT
         (SELECT COUNT(*) FROM users WHERE role != 'pending') AS accounts,
         (SELECT COUNT(*) FROM submissions WHERE state = 'approved')
           AS approved,
         (SELECT COUNT(*) FROM submissions WHERE state = 'rejected')
           AS rejected`,
    ).first(),
  ]);

  return {
    counts,
    submissions: submissions.results,
    recent: decided.results,
    people: people.results,
    accountCount: accounts.accounts,
    approvedCount: accounts.approved,
    rejectedCount: accounts.rejected,
  };
}

/**
 * Everyone who has ever signed in.
 *
 * @param {import("hono").Context} c Request context.
 * @returns {Promise<object[]>} The accounts, those with a role first.
 */
function allAccounts(c) {
  return c.env.DB.prepare(
    `SELECT user_id, login, name, role, created_at, last_seen_at,
            access_requested_at, access_request_note
     FROM users
     -- Accounts with no role first. Somebody who has signed in and not asked
     -- for anything is invisible everywhere else in the portal, and is
     -- exactly who this page exists to find: a request through the form is
     -- not the only way somebody says they would like to contribute.
     ORDER BY role = 'pending' DESC, last_seen_at DESC
     LIMIT 500`,
  ).all();
}

routes.get("/review", async (c) =>
  page(
    c,
    <Review {...(await reviewState(c))} viewer={c.get("viewer").user} />,
    { cache: "no-store" },
  ),
);

routes.get("/review/previous", async (c) => {
  const [counts, { results }] = await Promise.all([
    tabCounts(c.env.DB),
    c.env.DB.prepare(
      `SELECT s.*, d.name AS release_of_name
       FROM submissions s
       LEFT JOIN datasets d ON d.dataset_id = s.release_of_dataset_id
       WHERE s.state != 'pending'
       ORDER BY reviewed_at DESC LIMIT 200`,
    ).all(),
  ]);

  return page(
    c,
    <PreviousSubmissions
      counts={counts}
      submissions={results}
      bucket={c.env.SYNTHESIZER_SUBMISSIONS_BUCKET}
    />,
    { cache: "no-store" },
  );
});

routes.get("/review/:id{[0-9]+}", async (c) => {
  const [counts, submission] = await Promise.all([
    tabCounts(c.env.DB),
    c.env.DB.prepare(
      `SELECT s.*, d.name AS release_of_name
       FROM submissions s
       LEFT JOIN datasets d ON d.dataset_id = s.release_of_dataset_id
       WHERE s.submission_id = ?`,
    )
      .bind(Number(c.req.param("id")))
      .first(),
  ]);

  if (submission === null) {
    return page(
      c,
      <NotFound counts={counts} message="There is no such submission." />,
      { status: 404, cache: "no-store" },
    );
  }

  return page(
    c,
    <SubmissionReview
      counts={counts}
      submission={submission}
      bucket={c.env.SYNTHESIZER_SUBMISSIONS_BUCKET}
      duplicate={await duplicateOf(c.env, submission)}
    />,
    { cache: "no-store" },
  );
});

/**
 * Which roles this account may grant.
 *
 * A reviewer may let somebody submit, which is a small decision that should
 * not need escalating. Only an admin may grant the ability to publish into
 * the catalogue, or the ability to grant it.
 *
 * @param {object} viewer The account making the change.
 * @returns {string[]} The roles it may set.
 */
function grantableRoles(viewer) {
  return viewer.role === "admin"
    ? ["pending", "contributor", "reviewer", "admin"]
    : ["pending", "contributor"];
}

routes.get("/accounts", requireRole("reviewer"), async (c) =>
  page(
    c,
    <Accounts
      counts={await tabCounts(c.env.DB)}
      people={(await allAccounts(c)).results}
      viewer={c.get("viewer").user}
    />,
    { cache: "no-store" },
  ),
);

/**
 * Answer with whichever list the action was taken from.
 *
 * An overlay opened on the accounts page that answered by rendering the
 * review queue would read as having lost the page rather than as having saved
 * the change.
 *
 * @param {import("hono").Context} c Request context.
 * @param {object} viewer The account that acted.
 * @param {unknown} from Which page the overlay was opened on.
 * @param {string} note What happened.
 * @returns {Promise<Response>} The rendered page.
 */
async function accountsOrQueue(c, viewer, from, note) {
  if (from === "accounts") {
    return page(
      c,
      <Accounts
        counts={await tabCounts(c.env.DB)}
        people={(await allAccounts(c)).results}
        viewer={viewer}
        note={note}
      />,
      { cache: "no-store" },
    );
  }

  return page(
    c,
    <Review {...(await reviewState(c))} viewer={viewer} note={note} />,
    { cache: "no-store" },
  );
}

/**
 * Whether this account may act on that one, and why not when it may not.
 *
 * The same answer governs granting a role and revoking access, so it is asked
 * once: two copies of this would be two things to keep in step, and the one
 * that fell behind would be a way to do by one route what the other refuses.
 *
 * @param {object} viewer The account acting.
 * @param {object | null} target The account being acted on.
 * @returns {string | null} Why not, or null when they may.
 */
function refusalFor(viewer, target) {
  if (target === null) {
    return "There is no such account.";
  }
  if (!grantableRoles(viewer).includes(target.role)) {
    // What the account already holds has to be within the actor's gift, not
    // only what they are trying to give it -- otherwise a reviewer could
    // strip an admin of authority they could not themselves confer.
    return `Only an admin can change a ${target.role}.`;
  }
  if (target.user_id === viewer.user_id) {
    // Otherwise the last admin can remove their own authority and leave
    // nobody able to restore it -- recoverable only through the configured
    // administrator list, which is a worse way to find out about this.
    return "You cannot change your own role.";
  }
  return null;
}

/**
 * Find the account an action names.
 *
 * @param {import("hono").Context} c Request context.
 * @returns {Promise<object | null>} The account, or null.
 */
function targetAccount(c) {
  return c.env.DB.prepare(
    "SELECT user_id, login, role FROM users WHERE user_id = ?",
  )
    .bind(Number(c.req.param("id")))
    .first();
}

routes.post("/review/users/:id{[0-9]+}/revoke", async (c) => {
  const viewer = c.get("viewer").user;
  const form = await c.req.parseBody();
  const target = await targetAccount(c);

  let note = refusalFor(viewer, target);
  if (note === null) {
    // Both halves, because either alone leaves something behind: a role with
    // no session is an account that can sign straight back in with what it
    // had, and a session with no role is somebody still holding a key to a
    // door that has been locked.
    await c.env.DB.prepare(
      `UPDATE users
       SET role = 'pending', access_requested_at = NULL,
           access_request_note = NULL
       WHERE user_id = ?`,
    )
      .bind(target.user_id)
      .run();
    await endSessions(c.env, target.user_id);
    note = `${target.login} has been signed out and left with no role.`;
  }

  return accountsOrQueue(c, viewer, form.from, note);
});

routes.post("/review/users/:id{[0-9]+}", async (c) => {
  const viewer = c.get("viewer").user;
  const form = await c.req.parseBody();
  const role = String(form.role ?? "");
  const subject = Number(c.req.param("id"));

  const grantable = grantableRoles(viewer);
  const target = await targetAccount(c);

  let note;
  if (target === null) {
    note = "There is no such account.";
  } else if (!grantable.includes(role)) {
    note = `You cannot grant the ${role || "requested"} role.`;
  } else if (!grantable.includes(target.role)) {
    // The role being granted is not the only thing that needs checking. A
    // reviewer may grant `contributor`, and without this could set an admin
    // to `contributor` and strip the authority they could not confer -- so
    // what the account already holds has to be within their gift too.
    note = `Only an admin can change a ${target.role}.`;
  } else if (subject === viewer.user_id) {
    // Otherwise the last admin can remove their own authority and leave
    // nobody able to restore it -- recoverable only through the configured
    // administrator list, which is a worse way to find out about this.
    note = "You cannot change your own role.";
  } else {
    await c.env.DB.prepare(
      `UPDATE users
       SET role = ?,
           -- Granting or refusing answers the request either way, so it
           -- stops being something waiting to be attended to.
           access_requested_at = NULL,
           access_request_note = NULL
       WHERE user_id = ?`,
    )
      .bind(role, subject)
      .run();
    note = `${target.login} is now a ${role}.`;
  }

  return accountsOrQueue(c, viewer, form.from, note);
});

// Under the dataset's own path, because that is the page the form is on, but
// registered here with the rest of what only a reviewer may do. Mirrors
// `syndex-deprecate`: the same two statements, and the same rule that a
// release is only matched under the dataset it belongs to.
routes.post("/datasets/:name/deprecate", requireRole("reviewer"), async (c) => {
  const name = c.req.param("name");
  const form = await c.req.parseBody();
  const undo = form.undo === "1";
  const reason = String(form.reason ?? "").trim().slice(0, 1000);
  const release = Number(form.release || 0);

  const refuse = async (status, message) =>
    page(c, <NotFound counts={await tabCounts(c.env.DB)} message={message} />, {
      status,
      cache: "no-store",
    });

  if (!Number.isInteger(release) || release < 0) {
    return refuse(400, "That is not a release.");
  }
  if (!undo && reason === "") {
    return refuse(400, "A deprecation needs a reason.");
  }

  const when = undo ? null : new Date().toISOString();
  const why = undo ? null : reason;
  const changed = await (release === 0
    ? c.env.DB.prepare(
        `UPDATE datasets SET deprecated_at = ?, deprecation_reason = ?
         WHERE name = ? RETURNING name`,
      ).bind(when, why, name)
    : c.env.DB.prepare(
        `UPDATE releases SET deprecated_at = ?, deprecation_reason = ?
         WHERE release_id = ? AND dataset_id =
           (SELECT dataset_id FROM datasets WHERE name = ?)
         RETURNING release_id`,
      ).bind(when, why, release, name)
  ).first();

  if (changed === null) {
    return refuse(
      404,
      release === 0
        ? `There is no dataset named ${name}.`
        : `${name} has no release ${release}.`,
    );
  }

  // Back to the page it was done from, as a GET, so a reload does not do it
  // again. A reviewer's pages are never cached, so it shows at once; an
  // anonymous reader's copy catches up when its five minutes are over.
  return c.redirect(`${BASE}/datasets/${encodeURIComponent(name)}`, 303);
});

routes.post("/review/:id{[0-9]+}", async (c) => {
  const form = await c.req.parseBody();
  const decision = String(form.decision ?? "");

  // One of the two, said outright. Anything else used to be read as a
  // rejection -- including a form that arrived without the field at all --
  // and a rejection has no way back.
  if (decision !== "approved" && decision !== "rejected") {
    return page(
      c,
      <Review
        {...(await reviewState(c))}
        viewer={c.get("viewer").user}
        note="Nothing was decided: that was neither an approval nor a rejection."
      />,
      { status: 400, cache: "no-store" },
    );
  }

  // Approving is approving a file. A submission whose file has not arrived
  // can still be turned away, but there is nothing in it yet to approve.
  const submission = await c.env.DB.prepare(
    `UPDATE submissions
     SET state = ?, reviewed_at = ?, reviewer_note = ?, reviewed_by = ?
     WHERE submission_id = ? AND state = 'pending'
       AND (? = 'rejected' OR uploaded_at IS NOT NULL)
     RETURNING *`,
  )
    .bind(
      decision,
      new Date().toISOString(),
      String(form.reviewer_note ?? "").slice(0, 1000) || null,
      c.get("viewer").user.user_id,
      Number(c.req.param("id")),
      decision,
    )
    .first();

  let note;
  if (submission === null) {
    note =
      "Nothing was decided: that submission has already been reviewed, or" +
      " its file has not arrived yet.";
  } else if (decision === "rejected") {
    note = `${submission.name} rejected.`;
    // Nothing will publish it, so nothing else would close its issue.
    c.executionCtx.waitUntil(
      closeSubmissionIssue(c.env, submission, "Rejected in review."),
    );
  } else {
    // Checked before claiming, so an approval nothing can publish leaves the
    // row alone rather than claiming and releasing it.
    note = publicationPossible(c.env, submission) &&
      (await startPublication(c, submission.submission_id))
      ? `${submission.name} approved, and is being published.`
      : `${submission.name} approved. It could not be sent to be published` +
        " automatically, so its page has the commands to publish it by hand.";
  }

  return page(
    c,
    <Review {...(await reviewState(c))} viewer={c.get("viewer").user} note={note} />,
    { cache: "no-store" },
  );
});

/**
 * Claim an approved submission for one publication run, then ask for it.
 *
 * The claim is one conditional UPDATE, so two clicks at once cannot both
 * dispatch: only the one that moves the row to `running` goes on. A run that
 * has had longer than the workflow's time limit without reporting can be
 * claimed again; publishing upserts, so repeating one that did finish is
 * harmless. If the dispatch then fails, the row is released, but only while
 * it is still this attempt's.
 *
 * Awaited rather than left to run after the response: the page rendered next
 * says whether it is being published, and should be right.
 *
 * @param {import("hono").Context} c Request context.
 * @param {number} id The submission.
 * @returns {Promise<boolean>} Whether a run was asked for.
 */
async function startPublication(c, id) {
  const now = Date.now();
  const attempt = crypto.randomUUID();
  const claimed = await c.env.DB.prepare(
    `UPDATE submissions
     SET publication_state = 'running', publication_report_json = NULL,
         publication_attempt = ?, publication_started_at = ?
     WHERE submission_id = ? AND state = 'approved'
       AND (publication_state IS NULL OR publication_state = 'failed'
            OR (publication_state = 'running' AND publication_started_at < ?))
     RETURNING *`,
  )
    .bind(
      attempt,
      new Date(now).toISOString(),
      id,
      new Date(now - STALE_AFTER_MS).toISOString(),
    )
    .first();
  if (claimed === null) {
    return false;
  }

  const asked = await requestPublication(c.env, new URL(c.req.url).origin, claimed);
  if (!asked) {
    await c.env.DB.prepare(
      `UPDATE submissions
       SET publication_state = NULL, publication_attempt = NULL
       WHERE submission_id = ? AND publication_attempt = ?`,
    )
      .bind(id, attempt)
      .run();
  }
  return asked;
}

// Again, after a run that failed, one that was never asked for, or one that
// has gone quiet for longer than it is allowed to run.
routes.post("/review/:id{[0-9]+}/publish", async (c) => {
  const id = Number(c.req.param("id"));
  await startPublication(c, id);
  return c.redirect(`${BASE}/review/${id}`, 303);
});
