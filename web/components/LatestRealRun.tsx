import { CircleCheck, CircleSlash, Clock, ExternalLink } from "lucide-react";
import { Card } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import type { ReferenceRun } from "@/lib/reference-runs";

const WHEN = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

/**
 * The newest nightly reference run (#586), from the history the workflow commits
 * (#680). Everything shown comes from that record: a failed or cancelled run is
 * shown as such, never replaced by an older green one.
 */
export function LatestRealRun({ run }: { run: ReferenceRun | undefined }) {
  return (
    <Card className="flex flex-col gap-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 id="latest-run-heading" className="text-xl font-semibold">
            Latest real testnet payment
          </h2>
          <p className="mt-1 text-sm text-secondary-text">
            Testnet · self-hosted reference anchor · fiat payout simulated
          </p>
        </div>
        {!run ? null : run.outcome === "success" ? (
          <Badge variant="success">
            <CircleCheck size={12} aria-hidden="true" /> completed
          </Badge>
        ) : run.outcome === "failure" ? (
          <Badge variant="danger">
            <CircleSlash size={12} aria-hidden="true" /> failed
          </Badge>
        ) : (
          <Badge variant="warning">
            <Clock size={12} aria-hidden="true" /> cancelled
          </Badge>
        )}
      </div>

      {!run ? (
        <p className="text-sm text-secondary-text">No nightly run has been recorded yet.</p>
      ) : (
        <>
          {run.trail.length > 0 && (
            <p className="font-mono text-xs leading-6 text-secondary-text">
              {run.trail.join(" → ")}
            </p>
          )}
          <dl className="flex flex-col gap-2 border-t border-border pt-3 text-sm sm:flex-row sm:gap-8">
            <div>
              <dt className="text-xs text-secondary-text">Run</dt>
              <dd>
                <RunLink href={run.runUrl}>
                  <time dateTime={run.date}>{WHEN.format(new Date(run.date))} UTC</time>
                </RunLink>
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-xs text-secondary-text">Transaction</dt>
              <dd className="flex flex-wrap gap-3">
                {run.txHashes.length === 0
                  ? "none recorded"
                  : run.txHashes.map((hash) => (
                      <RunLink key={hash} href={`https://stellar.expert/explorer/testnet/tx/${hash}`}>
                        <span className="font-mono">
                          {hash.slice(0, 8)}…{hash.slice(-8)}
                        </span>
                      </RunLink>
                    ))}
              </dd>
            </div>
          </dl>
        </>
      )}
    </Card>
  );
}

function RunLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1 rounded text-blue-600 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600/40"
    >
      {children}
      <ExternalLink size={12} aria-hidden="true" />
      <span className="sr-only">(opens in a new tab)</span>
    </a>
  );
}
