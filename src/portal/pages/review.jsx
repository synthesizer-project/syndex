/** @jsxRuntime automatic */
/** @jsxImportSource hono/jsx */

/**
 * Reviewing: the queue, one submission, and the decision taken on it.
 *
 * A reviewer decides two things -- whether the file is what it says it is, and
 * whether it belongs in the catalogue -- and nothing here does either for
 * them. Approving records a decision; publishing stays with `syndex-upload`.
 *
 * The queue also carries the people waiting for access, since granting one is
 * part of the same sitting: those rows are `people.jsx`, and the checker's
 * verdict on a file is `validation.jsx`. This file is what arranges them.
 */

import { BASE } from "../base.js";
import {
  STALE_AFTER_MS,
  localFilename,
  publishMetadata,
  publishable,
} from "../data/publication.js";
import { date, size } from "../views/format.jsx";
import { Command, Layout } from "../views/layout.jsx";
import {
  ACCOUNTS_SHOWN,
  AccountRow,
  RequestRow,
  grantableFor,
} from "./people.jsx";
import {
  Fact,
  Fields,
  Section,
  SectionHead,
  StateBadge,
} from "./shared.jsx";
import {
  CheckBadge,
  CheckReport,
  verdictOf,
} from "./validation.jsx";

/**
 * What a reviewer can do to a dataset from its own page: retire it, retire
 * one release of it, or take either back.
 *
 * Rendered on the dataset page but kept here, with everything else only a
 * reviewer is shown. One form with a choice of what, rather than a button per
 * release, because every deprecation needs a reason and a reason field on
 * every row of the release table would be most of the table.
 *
 * @param {object} props Component props.
 * @param {object} props.dataset The dataset, with its releases.
 * @returns {unknown} The rendered section.
 */
export const Deprecation = ({ dataset }) => {
  const action = `${BASE}/datasets/${encodeURIComponent(dataset.name)}/deprecate`;
  const field = "w-full rounded-lg border border-muted bg-bg px-3 py-1.5";
  const deprecated = [
    ...(dataset.deprecated_at != null
      ? [{ label: "the whole dataset", release: "" }]
      : []),
    ...dataset.releases
      .filter((release) => release.deprecated_at != null)
      .map((release) => ({
        label: `release ${release.release_id}`,
        release: release.release_id,
      })),
  ];

  return (
    <Section title="Deprecate">
      <p class="mb-4 text-sm text-muted">
        Only reviewers see this. Nothing is deleted: the files stay
        downloadable, and the catalogue says they are deprecated and why.
        Deprecate the whole dataset when people should use something else, or
        one release when they should use a newer one.
      </p>
      <form
        method="post"
        action={action}
        data-confirm={`Mark this as deprecated? The catalogue and the API will say so at once.`}
        class="flex flex-wrap items-end gap-3"
      >
        <label for="deprecate-what">
          <span class="label-caps mb-1 block">What</span>
          <select id="deprecate-what" name="release" class={field}>
            <option value="">The whole dataset</option>
            {dataset.releases.map((release) => (
              <option value={release.release_id}>
                Release {release.release_id}
              </option>
            ))}
          </select>
        </label>
        <label for="deprecate-reason" class="min-w-48 flex-1">
          <span class="label-caps mb-1 block">Reason</span>
          <input
            id="deprecate-reason"
            name="reason"
            required
            maxlength="1000"
            placeholder="What to use instead, or what is wrong with it."
            class={field}
          />
        </label>
        <button type="submit" class="btn">
          Deprecate
        </button>
      </form>
      {deprecated.map((item) => (
        <form method="post" action={action} class="mt-3">
          <input type="hidden" name="undo" value="1" />
          <input type="hidden" name="release" value={item.release} />
          <button type="submit" class="btn-quiet">
            Remove the deprecation from {item.label}
          </button>
        </form>
      ))}
    </Section>
  );
};

/**
 * The command that fetches a submission's file from the bucket.
 *
 * Saved under the name `localFilename` gives it, extension and all, so the
 * file on disk says what it is and the commands after it name the same file.
 *
 * @param {object} submission The submission row.
 * @param {string} bucket The submissions bucket's name.
 * @returns {string} The command.
 */
function fetchCommand(submission, bucket) {
  return `npx wrangler r2 object get ${bucket}/${submission.r2_key} --file ${localFilename(submission)} --remote`;
}

/**
 * The commands that publish a submission, carrying what its contributor wrote.
 *
 * A bare `syndex-upload NAME` publishes the file with its filename as the
 * display name, no description, no citations, and no current release -- which
 * is how two approved grids once reached nobody. Everything the contributor
 * filled in goes in a metadata file instead, written by a quoted heredoc so
 * that nothing in their prose is read by the shell.
 *
 * @param {object} submission The submission row.
 * @returns {string} The shell commands, a dry run before the real one.
 */
export function publishCommands(submission) {
  const file = localFilename(submission);
  const entry = publishMetadata(submission);
  const type =
    submission.data_type === "other" ? "CHOOSE-A-TYPE" : submission.data_type;
  const metadata = `${submission.name}.json`;
  const upload = `syndex-upload ${file} --metadata ${metadata} --data-type ${type}`;
  // Keyed by the filename, which is what syndex-upload matches entries on.
  const json = JSON.stringify({ files: { [file]: entry } }, null, 2);

  return [
    `cat > ${metadata} <<'SYNDEX_EOF'`,
    json,
    "SYNDEX_EOF",
    `${upload} --dry-run`,
    upload,
    `syndex-previews --only ${submission.name} --apply`,
  ].join("\n");
}

/**
 * The stages a submission passes through, in order.
 *
 * One list read twice: as the flow chart across the top of the queue and of
 * a submission's page, and as the sections of that page each box links to,
 * so the two cannot disagree.
 */
export const STAGES = [
  {
    id: "submitted",
    title: "Submitted",
    who: "Contributor",
    summary: "Metadata and file sent",
    body:
      "What the contributor says this is. A submission reaches the queue " +
      "once its file has arrived in the submissions bucket.",
  },
  {
    id: "validated",
    title: "Validated",
    who: "Automatic",
    summary: "syndex-check runs on GitHub Actions",
    body:
      "What the file says it is, from syndex-check run on GitHub Actions " +
      "when the upload finished. A failed or missing verdict blocks nothing: " +
      "run the checker yourself in the next stage.",
  },
  {
    id: "checked",
    title: "Checked",
    who: "Reviewer",
    summary: "Fetch the file and read it",
    body:
      "Fetch the file and run the checker on it. Compare the type, the axes, " +
      "and whether the name, description and citations in stage 1 describe " +
      "what is actually there.",
  },
  {
    id: "decided",
    title: "Approved",
    who: "Reviewer",
    summary: "Approve, or reject with a note",
    body:
      "Approving publishes it at once, with nothing more for you to run. " +
      "Rejecting sends the contributor your note. Neither is undone from " +
      "here; a published mistake is a deprecation and a new release.",
  },
  {
    id: "published",
    title: "Published",
    who: "Automatic",
    summary: "syndex-upload runs on GitHub Actions",
    body:
      "A GitHub Actions run publishes the file with syndex-upload, using " +
      "what the contributor wrote, makes it the current release, and renders " +
      "its preview. Runners have 14 GB of disk, so the largest grids are " +
      "published by hand from a machine that already has them.",
  },
];

/**
 * Which stage a submission is waiting in.
 *
 * @param {object} submission The submission row.
 * @returns {string} The id of a stage in `STAGES`.
 */
function currentStage(submission) {
  if (submission.state === "rejected") return "decided";
  if (submission.state === "approved") return "published";
  if (submission.uploaded_at === null) return "submitted";
  if (submission.validation_state === "running") return "validated";
  return "checked";
}

/**
 * The stages as a row of boxes, wrapping to a column on a phone.
 *
 * On a submission's page each box links to its section below and the stage
 * the submission is waiting in is marked; on the queue it is a summary of
 * the process and links nowhere.
 *
 * @param {object} props Component props.
 * @param {string | null} props.current The stage to mark, or none.
 * @returns {unknown} The rendered flow chart.
 */
const ReviewFlow = ({ current = null }) => (
  <nav aria-label="How a submission is reviewed" class="mb-10">
    <ol class="flex flex-col gap-2 sm:flex-row sm:items-stretch">
      {STAGES.map((stage, index) => {
        const here = stage.id === current;
        const box = `card block flex-1 p-3 text-text no-underline ${
          here ? "border-accent-light" : ""
        } ${current === null ? "" : "card-link"}`;
        const inner = (
          <>
            <span class="label-caps block">
              {index + 1} · {stage.who}
            </span>
            <span class="block">{stage.title}</span>
            <span class="block text-xs text-muted">{stage.summary}</span>
          </>
        );
        return (
          <li class="flex flex-1 flex-col items-stretch gap-2 sm:flex-row sm:items-center">
            {current === null ? (
              <div class={box}>{inner}</div>
            ) : (
              <a
                href={`#${stage.id}`}
                class={box}
                aria-current={here ? "step" : undefined}
              >
                {inner}
              </a>
            )}
            {index < STAGES.length - 1 && (
              <span aria-hidden="true" class="text-center text-muted">
                <span class="sm:hidden">↓</span>
                <span class="hidden sm:inline">→</span>
              </span>
            )}
          </li>
        );
      })}
    </ol>
  </nav>
);

/**
 * One stage of a submission's page: what it is, where the submission is
 * relative to it, and everything needed to do it.
 *
 * @param {object} props Component props.
 * @param {number} props.index The stage's place in `STAGES`.
 * @param {string} props.status "done", "now", or "later".
 * @returns {unknown} The rendered section.
 */
const Stage = ({ index, status, children }) => {
  const stage = STAGES[index];
  return (
    <section id={stage.id} class="mb-12 scroll-mt-6">
      <div class="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-line pb-2">
        <h2 class="text-xl">
          {index + 1}. {stage.title}
        </h2>
        <span class="label-caps">{stage.who}</span>
        <span
          class={`label-caps ml-auto ${status === "now" ? "text-accent-light" : ""}`}
        >
          {{ done: "done", now: "you are here", later: "not yet" }[status]}
        </span>
      </div>
      <p class="mb-5 max-w-prose text-sm text-muted">{stage.body}</p>
      {children}
    </section>
  );
};

/**
 * A labelled command, for a stage that has more than one.
 *
 * @param {object} props Component props.
 * @param {string} props.label What running it does.
 * @returns {unknown} The rendered step.
 */
const Step = ({ label, children }) => (
  <div class="mb-4 last:mb-0">
    <p class="label-caps mb-2">{label}</p>
    {children}
  </div>
);

/**
 * Where an approved submission's publication has got to.
 *
 * Approving asks a GitHub Actions run to publish the file; this is what that
 * run reported. When there is no run to wait for -- it failed, or one could
 * not be asked for -- the commands to do it by hand are here, and so is the
 * button to ask again.
 *
 * @param {object} props Component props.
 * @param {object} props.submission The approved submission row.
 * @param {string} props.bucket The submissions bucket's name.
 * @returns {unknown} The rendered panel.
 */
const Publication = ({ submission, bucket }) => {
  const state = submission.publication_state ?? null;
  let report = null;
  try {
    report = JSON.parse(submission.publication_report_json ?? "null");
  } catch {
    report = null;
  }
  const errors = Array.isArray(report?.errors) ? report.errors : [];
  // A run that has had longer than the workflow may take and never reported:
  // killed, or its report lost. Publishing upserts, so asking again is safe.
  const stale =
    state === "running" &&
    Date.now() - Date.parse(submission.publication_started_at ?? "") > STALE_AFTER_MS;
  const retryable = state === null || state === "failed" || stale;

  return (
    <div class="text-sm">
      {state === "published" && (
        <p>
          Published {date(submission.published_at)}:{" "}
          <a href={`${BASE}/datasets/${encodeURIComponent(submission.name)}`}>
            {submission.name}
          </a>
        </p>
      )}
      {state === "running" && !stale && (
        <p>Being published by a GitHub Actions run. This page updates when it reports back.</p>
      )}
      {stale && (
        <p class="text-accent-light">
          The publication run never reported back. It may have published and
          lost its report; asking again is safe either way.
        </p>
      )}
      {state === "failed" && (
        <>
          <p class="text-accent-light">The publication run failed.</p>
          {errors.length > 0 && (
            <ul class="mt-2 list-disc pl-5">
              {errors.map((error) => (
                <li>{String(error)}</li>
              ))}
            </ul>
          )}
        </>
      )}
      {state === null && (
        <p>
          {publishable(submission)
            ? "Not sent to be published: a run could not be asked for."
            : "Not sent to be published: submitted as other, so the type is yours to choose."}
        </p>
      )}
      {retryable && (
        <>
          {publishable(submission) && (
            <form
              method="post"
              action={`${BASE}/review/${submission.submission_id}/publish`}
              class="mt-3"
            >
              <button type="submit" class="btn">
                {state === null ? "Publish" : "Try again"}
              </button>
            </form>
          )}
          <details class="mt-3">
            <summary class="cursor-pointer text-muted">Publish it by hand</summary>
            <p class="my-2 text-xs text-muted">
              Read the dry run before the real one.
            </p>
            <Command>
              {`${fetchCommand(submission, bucket)}\n`}
              {publishCommands(submission)}
            </Command>
          </details>
        </>
      )}
    </div>
  );
};

/**
 * Where an approved submission's publication is, in a word and a colour.
 *
 * @param {object} props Component props.
 * @param {string | null} props.state The recorded publication state.
 * @returns {unknown} The rendered badge.
 */
const PublicationBadge = ({ state }) => {
  const looks = {
    published: ["published", "border border-accent-light text-accent-light"],
    running: ["publishing…", "border border-line text-muted"],
    failed: ["failed", "bg-accent-light text-bg"],
  };
  const [word, style] = looks[state] ?? ["not started", "border border-line text-muted"];
  return <span class={`rounded-full px-2.5 py-0.5 text-xs ${style}`}>{word}</span>;
};

/**
 * The three things a submission's status is made of, each named.
 *
 * Side by side, two unlabelled pills read as one status said twice; "pending"
 * next to "passed" says nothing about which is the review and which the file.
 *
 * @param {object} props Component props.
 * @param {object} props.submission The submission row.
 * @param {object | null} props.duplicate Whatever already holds its bytes.
 * @returns {unknown} The rendered strip.
 */
const StatusStrip = ({ submission, duplicate = null }) => (
  <dl class="flex flex-wrap gap-x-8 gap-y-3">
    <div>
      <dt class="label-caps mb-1">Review</dt>
      <dd><StateBadge state={submission.state} /></dd>
    </div>
    <div>
      <dt class="label-caps mb-1">Validation</dt>
      <dd>
        <CheckBadge state={verdictOf(submission, duplicate)} />
        {submission.validation_state == null && (
          <span class="text-xs text-muted">not run</span>
        )}
      </dd>
    </div>
    {submission.state === "approved" && (
      <div>
        <dt class="label-caps mb-1">Publication</dt>
        <dd><PublicationBadge state={submission.publication_state ?? null} /></dd>
      </div>
    )}
  </dl>
);

/**
 * One submission, summarised to what decides whether to open it.
 *
 * Name, status, and four labelled facts. The description, the citations, the
 * digest and the commands all live on the submission's own page: a queue is
 * for choosing what to look at, and a card carrying everything is not a
 * summary.
 *
 * @param {object} props Component props.
 * @param {object} props.submission The submission row.
 * @returns {unknown} The rendered card.
 */
const SubmissionCard = ({ submission }) => {
  const arrived = submission.uploaded_at !== null;

  return (
    <li>
      <a
        href={`${BASE}/review/${submission.submission_id}`}
        class="card card-link block h-full p-6 text-text no-underline"
      >
        <span class="block font-mono text-lg break-all">{submission.name}</span>
        <p class="mt-1 text-sm text-muted">{submission.display_name}</p>

        <div class="mt-4">
          <StatusStrip
            submission={submission}
            duplicate={submission.duplicate ? {} : null}
          />
        </div>

        <div class="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 border-t border-line pt-4 sm:grid-cols-4">
          <Fact label="type">{submission.data_type}</Fact>
          <Fact label="size">
            {arrived ? (
              size(submission.uploaded_size_bytes)
            ) : (
              <span class="text-accent-light">no file yet</span>
            )}
          </Fact>
          <Fact label="submitted">{date(submission.submitted_at)}</Fact>
          <Fact label="by">{submission.submitter_name}</Fact>
        </div>
      </a>
    </li>
  );
};

/**
 * What the contributor says the submission is.
 *
 * Kept apart from what the file contains, because comparing the two is most
 * of a review.
 *
 * @param {object} props Component props.
 * @param {object} props.submission The submission row.
 * @returns {unknown} The rendered card.
 */
const Claim = ({ submission }) => (
  <Section title="What the contributor says">
    <Fields
      spaced
      entries={[
        ["type", submission.data_type],
        [
          "new release of",
          submission.release_of_name ? (
            <span class="font-mono break-all">{submission.release_of_name}</span>
          ) : null,
        ],
        ["description", submission.description],
        [
          "citations",
          submission.citations ? (
            <ul>
              {submission.citations
                .split(/\s+/)
                .filter(Boolean)
                .map((bibcode) => (
                  <li class="font-mono">{bibcode}</li>
                ))}
            </ul>
          ) : null,
        ],
        ["licence", submission.licence],
        ["notes", submission.notes],
        [
          "size",
          submission.uploaded_at !== null ? size(submission.uploaded_size_bytes) : "no file yet",
        ],
        ["submitted", date(submission.submitted_at)],
        [
          "by",
          <>
            {submission.submitter_name}
            {submission.submitter_email && (
              <a
                href={`mailto:${submission.submitter_email}`}
                class="block text-xs break-all"
              >
                {submission.submitter_email}
              </a>
            )}
          </>,
        ],
      ]}
    />
  </Section>
);

/**
 * The review queue.
 *
 * A way in to the things that need deciding, rather than the deciding itself.
 * Three kinds of thing wait here and they are not the same kind: people
 * nobody has answered, files nobody has read, and the record of everything
 * already settled. Each is summarised to what decides whether to open it, and
 * opening it is a page of its own -- which is what stops one long submission
 * with a lot to say from burying the six behind it.
 *
 * @param {object} props Component props.
 * @returns {unknown} The rendered page.
 */
export const Review = ({
  counts,
  submissions,
  approvedCount = 0,
  rejectedCount = 0,
  recent = [],
  people = [],
  accountCount = 0,
  viewer,
  note = null,
}) => {
  const grantable = grantableFor(viewer);
  const asking = people.filter((person) => person.access_requested_at !== null);
  const holding = people.filter((person) => person.access_requested_at === null);

  return (
    <Layout title="Review queue" counts={counts} active={null}>
      <h1 class="mb-8 text-3xl sm:text-4xl">Review queue</h1>
      <ReviewFlow />

      {note !== null && (
        <p role="status" class="mb-8 rounded border border-accent-light p-3 text-sm">
          {note}
        </p>
      )}

      {asking.length > 0 && (
        <section class="mb-10">
          <SectionHead title={`Waiting for access (${asking.length})`} />
          <ul class="card divide-y divide-line p-0">
            {asking.map((person) => (
              <RequestRow
                person={person}
                grantable={grantable}
                viewer={viewer}
                from="review"
              />
            ))}
          </ul>
        </section>
      )}

      <section class="mb-10">
        <SectionHead
          title={
            submissions.length === 0
              ? "Nothing waiting to be read"
              : `Waiting to be read (${submissions.length})`
          }
        />
        {submissions.length === 0 ? (
          <p class="text-muted">
            Every submission has been decided. Contributors are told the
            outcome on their own submission page.
          </p>
        ) : (
          <ul class="grid gap-6 sm:grid-cols-2">
            {submissions.map((submission) => (
              <SubmissionCard submission={submission} />
            ))}
          </ul>
        )}
      </section>

      {approvedCount + rejectedCount > 0 && (
        <section class="mb-10">
          <SectionHead title="Past submissions" />
          <a
            href={`${BASE}/review/previous`}
            class="card card-link block p-6 text-text no-underline"
          >
            <div class="flex flex-wrap gap-x-10 gap-y-4">
              <div>
                <span class="block text-2xl tabular-nums">{approvedCount}</span>
                <span class="label-caps">approved</span>
              </div>
              <div>
                <span class="block text-2xl tabular-nums">{rejectedCount}</span>
                <span class="label-caps">rejected</span>
              </div>
            </div>
            {recent.length > 0 && (
              <ul class="mt-5 grid gap-2 border-t border-line pt-4 text-sm">
                {recent.map((submission) => (
                  <li class="flex flex-wrap items-baseline gap-x-3">
                    <span class="flex-1 font-mono break-all">
                      {submission.name}
                    </span>
                    <StateBadge state={submission.state} />
                    <span class="text-xs text-muted">
                      {date(submission.reviewed_at)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </a>
        </section>
      )}

      {holding.length > 0 && (
        <section>
          <SectionHead
            title="Accounts"
            action={
              <a href={`${BASE}/accounts`} class="text-sm">
                {accountCount > ACCOUNTS_SHOWN
                  ? `All ${accountCount} accounts`
                  : "Manage accounts"}
              </a>
            }
          />
          <ul class="card divide-y divide-line p-0">
            {holding.slice(0, ACCOUNTS_SHOWN).map((person) => (
              <AccountRow
                person={person}
                grantable={grantable}
                viewer={viewer}
                from="review"
              />
            ))}
          </ul>
        </section>
      )}
    </Layout>
  );
};

/**
 * One submission, on a page of its own, laid out as the stages it passes
 * through.
 *
 * The flow chart at the top marks where it is and links to each stage
 * below, and each stage carries everything needed to do it -- what to read,
 * the commands to run, the decision -- so a reviewer arriving from a link
 * has nothing else to open.
 *
 * @param {object} props Component props.
 * @returns {unknown} The rendered page.
 */
export const SubmissionReview = ({
  counts,
  submission,
  bucket,
  duplicate = null,
}) => {
  const pending = submission.state === "pending";
  const arrived = submission.uploaded_at !== null;
  const current = currentStage(submission);
  const at = STAGES.findIndex((stage) => stage.id === current);
  const finished =
    submission.state === "approved" && submission.publication_state === "published";
  const status = (index) =>
    index < at || finished ? "done" : index === at ? "now" : "later";
  const file = localFilename(submission);

  return (
    <Layout title={`Review ${submission.name}`} counts={counts} active={null}>
      <p class="mb-4 text-sm">
        <a href={`${BASE}/review`}>Back to the queue</a>
      </p>
      <h1 class="text-2xl break-all sm:text-3xl">{submission.name}</h1>
      <p class="mt-1 mb-6 text-muted">{submission.display_name}</p>
      <div class="mb-8">
        <StatusStrip submission={submission} duplicate={duplicate} />
      </div>

      <ReviewFlow current={current} />

      <Stage index={0} status={status(0)}>
        <Claim submission={submission} />
      </Stage>

      <Stage index={1} status={status(1)}>
        <CheckReport submission={submission} duplicate={duplicate} />
      </Stage>

      <Stage index={2} status={status(2)}>
        <section class="card p-6">
          {arrived ? (
            <>
              <Step label="Fetch the file">
                <Command>{fetchCommand(submission, bucket)}</Command>
              </Step>
              <Step label="Check it">
                <Command>syndex-check {file}</Command>
              </Step>
              {submission.submitter_email && (
                <Step label="Questions">
                  <p class="text-sm">
                    Ask the contributor at{" "}
                    <a href={`mailto:${submission.submitter_email}`} class="break-all">
                      {submission.submitter_email}
                    </a>
                    .
                  </p>
                </Step>
              )}
            </>
          ) : (
            <p class="text-sm text-muted">
              The file has not arrived yet, so there is nothing to fetch.
            </p>
          )}
        </section>
      </Stage>

      <Stage index={3} status={status(3)}>
        <section class="card p-6">
          {pending ? (
            <form
              method="post"
              action={`${BASE}/review/${submission.submission_id}`}
              class="flex flex-wrap items-end gap-3"
            >
              {!arrived && (
                <p class="w-full text-sm text-muted">
                  The file has not arrived yet, so there is nothing to approve.
                  It can still be rejected.
                </p>
              )}
              <label for={`note-${submission.submission_id}`} class="min-w-48 flex-1">
                <span class="label-caps mb-1 block">Note to the contributor</span>
                <input
                  id={`note-${submission.submission_id}`}
                  name="reviewer_note"
                  maxlength="1000"
                  placeholder="Why, especially if you are rejecting it."
                  class="w-full rounded-lg border border-muted bg-bg px-3 py-1.5"
                />
              </label>
              {arrived && (
                <button
                  type="submit"
                  name="decision"
                  value="approved"
                  data-confirm={`Approve ${submission.name}? It is published to the catalogue at once, the contributor is told, and neither is undone from here.`}
                  class="btn"
                >
                  Approve and publish
                </button>
              )}
              <button
                type="submit"
                name="decision"
                value="rejected"
                data-confirm={`Reject ${submission.name}? The contributor is told, with the note above, and the decision is not undone from here.`}
                class="btn-quiet"
              >
                Reject
              </button>
            </form>
          ) : (
            <Fields
              entries={[
                ["decision", <StateBadge state={submission.state} />],
                ["decided", submission.reviewed_at ? date(submission.reviewed_at) : null],
                ["note", submission.reviewer_note],
              ]}
            />
          )}
        </section>
      </Stage>

      <Stage index={4} status={status(4)}>
        <section class="card p-6">
          {submission.state === "approved" ? (
            <Publication submission={submission} bucket={bucket} />
          ) : (
            <p class="text-sm text-muted">
              {pending
                ? "Starts by itself when you approve."
                : "Rejected, so nothing is published."}
            </p>
          )}
        </section>
      </Stage>
    </Layout>
  );
};

/**
 * Everything already settled, on a page of its own.
 *
 * The same cards as the queue, newest decision first: each opens the
 * submission's own page, where the detail is.
 *
 * @param {object} props Component props.
 * @returns {unknown} The rendered page.
 */
export const PreviousSubmissions = ({ counts, submissions }) => (
  <Layout title="Past submissions" counts={counts} active={null}>
    <p class="mb-4 text-sm">
      <a href={`${BASE}/review`}>Back to the queue</a>
    </p>
    <h1 class="mb-8 text-3xl sm:text-4xl">Past submissions</h1>
    {submissions.length === 0 ? (
      <p class="text-muted">Nothing has been decided yet.</p>
    ) : (
      <ul class="grid gap-6 sm:grid-cols-2">
        {submissions.map((submission) => (
          <SubmissionCard submission={submission} />
        ))}
      </ul>
    )}
  </Layout>
);
