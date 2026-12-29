import { useState } from "react";
import { t } from "./i18n.ts";
import { formatErrorReport, type ErrorReport } from "../core/error-report.ts";

async function copyDetails(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall back to a temporary selection below */
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export function ErrorReportView({
  report,
  compact = false,
  alert = true,
  className = "",
}: {
  report: ErrorReport;
  compact?: boolean;
  alert?: boolean;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const file = report.file;
  const message = t(report.message, { file: file || t("the source file") });
  const operation = t(report.operation);
  const next = t(report.next, { file: file || t("the file") });
  const step = report.step ? t(report.step) : "";
  const details = report.details?.trim();
  const copy = async () => {
    const ok = await copyDetails(formatErrorReport({ ...report, operation, message, next }));
    setCopied(ok);
    setCopyFailed(!ok);
    if (ok) setTimeout(() => setCopied(false), 2500);
  };
  return (
    <div className={`error-report${compact ? " is-compact" : ""}${className ? ` ${className}` : ""}`} data-error-kind={report.kind} role={alert ? "alert" : "group"}>
      <div className="error-report-head">
        <strong className="error-report-title">{operation}</strong>
        {report.kind !== "unknown" && <span className="error-report-kind">{t(report.kind.replace(/_/g, " "))}</span>}
      </div>
      <p className="error-report-message">{message}</p>
      {(file || step) && (
        <dl className="error-report-meta">
          {file && <div><dt>{t("File")}</dt><dd><code>{file}</code></dd></div>}
          {step && <div><dt>{t("Step")}</dt><dd>{step}</dd></div>}
        </dl>
      )}
      <p className="error-report-next"><span>{t("Next step")}</span> {next}</p>
      {details && (
        <details className="error-report-details">
          <summary>{t("Technical details")}</summary>
          <div className="error-report-detail-body">
            <pre>{details}</pre>
            <button type="button" className="error-report-copy" onClick={() => void copy()} aria-live="polite">
              {copied ? t("Copied") : copyFailed ? t("Could not copy") : t("Copy details")}
            </button>
          </div>
        </details>
      )}
    </div>
  );
}
