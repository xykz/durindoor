"use client";

import { useState } from "react";
import { Button, Modal } from "@/shared/components";
import { translate } from "@/i18n/runtime";
import { isFunction, isObject } from "../../../../../shared/utils/typeChecks.js";

const PLACEHOLDER = `{
  "account": { "uid": "…", "nickname": "…", "sso": { "domain": "" } },
  "auth": {
    "accessToken": "eyJhbGc…",
    "refreshToken": "eyJhbGc…",
    "tokenType": "Bearer",
    "domain": "www.workbuddy.cn"
  }
}`;

function normalizeAccounts(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && isObject(parsed)) {
    if (Array.isArray(parsed.accounts) && !isObject(parsed.auth)) return parsed.accounts;
    return [parsed];
  }
  return null;
}

/** Dashboard importer for a WorkBuddy desktop credential file (CodeBuddy CN OAuth). */
export default function BulkImportCodebuddyCnModal({ isOpen, onClose, onSuccess }) {
  const [fileInputKey, setFileInputKey] = useState(0);
  const [fileName, setFileName] = useState("");
  const [jsonText, setJsonText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState(null);

  const reset = () => {
    setFileName("");
    setJsonText("");
    setError("");
    setResult(null);
    setFileInputKey((key) => key + 1);
  };

  const handleClose = () => {
    if (submitting) return;
    reset();
    onClose();
  };

  const handleFile = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setError("");
    setResult(null);
    try {
      setJsonText(await file.text());
      setFileName(file.name);
    } catch (readError) {
      setError(readError.message || translate("Could not read file"));
    }
  };

  const handleSubmit = async () => {
    setError("");
    setResult(null);

    let accounts;
    try {
      accounts = normalizeAccounts(JSON.parse(jsonText.trim()));
    } catch (parseError) {
      setError(`${translate("Invalid JSON")}: ${parseError.message}`);
      return;
    }
    if (!accounts?.length) {
      setError(translate("No accounts found in input"));
      return;
    }

    setSubmitting(true);
    try {
      const response = await fetch("/api/oauth/codebuddy-cn/bulk-import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accounts }),
      });
      const data = await response.json();
      if (!response.ok) {
        setError(data?.error || `Request failed: ${response.status}`);
        return;
      }
      setResult(data);
      if (data.success > 0 && isFunction(onSuccess)) onSuccess();
    } catch (requestError) {
      setError(requestError.message || translate("Request failed"));
    } finally {
      setSubmitting(false);
    }
  };

  const failedItems = result?.results?.filter((item) => !item.ok) || [];

  return (
    <Modal isOpen={isOpen} title={translate("Import CodeBuddy CN Accounts")} onClose={handleClose}>
      <div className="flex flex-col gap-4">
        <p className="text-xs text-text-muted">
          {translate("Upload or paste the WorkBuddy desktop credential file. The account is saved as-is and never validated against the provider, so this import cannot consume the refresh token.")}
        </p>
        <div className="flex items-center gap-2">
          <input
            key={fileInputKey}
            type="file"
            accept=".info,.json,application/json,text/plain"
            onChange={handleFile}
            disabled={submitting}
            className="text-xs text-text-muted file:mr-2 file:rounded file:border file:border-accent/30 file:bg-sidebar file:px-2 file:py-1 file:text-xs file:text-text-main"
            aria-label={translate("WorkBuddy credential file")}
          />
          {fileName && <span className="text-xs text-text-muted break-all">{fileName}</span>}
        </div>
        <textarea
          className="w-full rounded border border-accent/30 bg-sidebar p-2 text-sm font-mono resize-y min-h-[200px] focus:outline-none focus:ring-1 focus:ring-primary"
          placeholder={PLACEHOLDER}
          value={jsonText}
          onChange={(event) => setJsonText(event.target.value)}
          disabled={submitting}
          aria-label={translate("WorkBuddy credential JSON")}
        />
        {error && <p className="text-xs text-red-500 break-words">{error}</p>}
        {result && (
          <div className="flex flex-col gap-2">
            <p className={`text-sm font-medium ${result.failed ? "text-yellow-400" : "text-green-400"}`}>
              {result.success} {translate("added")}{result.failed ? `, ${result.failed} ${translate("failed")}` : ""}
            </p>
            {result.results?.some((item) => item.ok && item.expiredAtImport) && (
              <p className="text-xs text-yellow-400">
                {translate("Some imported tokens had already expired. They renew on first use.")}
              </p>
            )}
            {failedItems.length > 0 && (
              <ul className="rounded border border-accent/20 bg-sidebar/50 p-2 text-xs font-mono max-h-40 overflow-y-auto">
                {failedItems.map((item) => (
                  <li key={item.index} className="text-red-400">[{item.index}] {item.error}</li>
                ))}
              </ul>
            )}
          </div>
        )}
        <div className="flex gap-2">
          <Button onClick={handleSubmit} fullWidth disabled={submitting || !jsonText.trim()}>
            {submitting ? translate("Importing...") : translate("Import All")}
          </Button>
          <Button onClick={handleClose} variant="ghost" fullWidth disabled={submitting}>
            {translate("Close")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
