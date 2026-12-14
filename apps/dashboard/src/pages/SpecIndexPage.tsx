import React from "react";
import catalogText from "../../../../docs/spec-catalog/catalog.json?raw";
import { gatewayUrl } from "../lib/gateway-base.js";
import { pinnedSpecLink, type SpecCatalog } from "../lib/spec-catalog.js";

const CATALOG = JSON.parse(catalogText) as SpecCatalog;

export function SpecIndexPage({ catalog = CATALOG }: { catalog?: SpecCatalog }) {
  const [served, setServed] = React.useState<{ commit: string | null; settled: boolean }>({
    commit: null,
    settled: false,
  });
  const healthRead = React.useRef<Promise<string | null> | null>(null);

  React.useEffect(() => {
    let active = true;
    async function loadCommit() {
      let commit: string | null = null;
      try {
        const response = await fetch(gatewayUrl("/api/health"));
        if (response.ok) {
          const body: unknown = await response.json();
          if (body !== null && typeof body === "object" && "commit" in body
            && typeof body.commit === "string" && /^[0-9a-f]{40}$/.test(body.commit)) {
            commit = body.commit;
          }
        }
      } catch {
        // A failed health read leaves every catalog record visible.
      }
      return commit;
    }
    // Reuse the read when StrictMode replays the effect for the same mount.
    healthRead.current ??= loadCommit();
    void healthRead.current.then((commit) => {
      if (active) setServed({ commit, settled: true });
    });
    return () => { active = false; };
  }, []);

  return (
    <div className="min-h-screen bg-[#050a0e] py-12 px-4">
      <article className="mx-auto max-w-3xl space-y-6 text-white/70 leading-relaxed">
        <h1 className="text-3xl font-bold text-[#6effc0]">Protocol specifications</h1>
        <p>This index lists the published specification files of the protocol, as the catalog records them at the version this site serves. Reading it needs no account.</p>
        <p><a className="underline" href="/spec-catalog/catalog.json">Machine-readable catalog (JSON)</a></p>
        {served.commit !== null ? (
          <p>Served commit: <code className="break-all">{served.commit}</code></p>
        ) : served.settled ? (
          <p>The served version is unknown right now, so the files are listed without links. Each sha256 still identifies the exact bytes.</p>
        ) : null}
        <section className="space-y-3">
          <h2 className="text-xl font-semibold text-[#3b82f6]">What the statuses mean</h2>
          <p>Each file has three separate statuses: document status, implementation status and test evidence. Each one is shown on its own. Unknown means nobody has recorded that status yet, so it is not demonstrated.</p>
        </section>
        <section className="space-y-3">
          <h2 className="text-xl font-semibold text-[#3b82f6]">What this index does not claim</h2>
          <p>Listing a file does not mean that what it describes is implemented, deployed or supported. Only its statuses say that, one at a time.</p>
        </section>
        <section className="space-y-3">
          <h2 className="text-xl font-semibold text-[#3b82f6]">The files and the hosted service</h2>
          <p>The hosted service at this site is separate from these files. Reading the files needs no account. A file is linked only when its review state is reviewed. Each link opens a file at the exact commit this site was built from, and each sha256 identifies its exact bytes.</p>
        </section>
        <section className="space-y-6">
          <h2 className="text-xl font-semibold text-[#3b82f6]">Files</h2>
          {catalog.records.map((record) => {
            const link = pinnedSpecLink(record, served.commit);
            return (
              <section key={record.id} className="space-y-3">
                <h3 className="text-lg font-semibold">{record.title}</h3>
                <dl className="space-y-2 text-sm">
                  <div><dt>Kind</dt><dd>{record.kind}</dd></div>
                  <div><dt>Version</dt><dd>{record.version}</dd></div>
                  <div><dt>Document status</dt><dd>{record.documentStatus}</dd></div>
                  <div><dt>Implementation status</dt><dd>{record.implementationStatus}{record.implementationStatus === "unknown" ? " (not demonstrated)" : ""}</dd></div>
                  <div><dt>Test evidence</dt><dd>{record.testEvidence}</dd></div>
                  <div><dt>Review</dt><dd>{record.review}</dd></div>
                  <div><dt>Depends on</dt><dd>{record.dependsOn === "unknown" ? "unknown" : record.dependsOn.join(", ")}</dd></div>
                  {record.incomplete.length > 0 && <div><dt>Incomplete</dt><dd>{record.incomplete.join(", ")}</dd></div>}
                  <div>
                    <dt>File</dt>
                    <dd className="break-all">{link ? <a className="underline" href={link} target="_blank" rel="noopener noreferrer">{record.path}</a> : record.path}</dd>
                  </div>
                  <div><dt>Bytes</dt><dd>{record.bytes}</dd></div>
                  <div><dt>sha256</dt><dd><code className="break-all">{record.sha256}</code></dd></div>
                </dl>
                <div className="flex flex-wrap gap-3">
                  {link && <button type="button" className="text-sm underline" aria-label={`Copy link to ${record.title}`} onClick={() => { void navigator.clipboard.writeText(link); }}>Copy link</button>}
                  <button type="button" className="text-sm underline" aria-label={`Copy sha256 of ${record.title}`} onClick={() => { void navigator.clipboard.writeText(record.sha256); }}>Copy sha256</button>
                </div>
              </section>
            );
          })}
        </section>
      </article>
    </div>
  );
}
