import { NextResponse } from "next/server";
import { createProviderConnection, getProviderConnections } from "@/models";
import {
  collectSecrets,
  normalizeAccounts,
  normalizeCandidate,
  redactMessage,
} from "@/lib/oauth/codebuddyCnImport";

/**
 * Import CodeBuddy CN accounts from a WorkBuddy desktop credential file.
 *
 * This route is deliberately network-free: the grant is stored exactly as it
 * appears in the file and is never validated against the vendor. A validation
 * probe would spend the single-use refresh token for a credential that might
 * not even be used, and the vendor revokes the whole grant family when it sees
 * surprising refresh traffic. The first real chat request is the only thing
 * that ever exercises an imported token.
 *
 * Items run serially because connection priority assignment reads the current
 * maximum. Tokens, phone numbers and session ids are redacted from every error
 * before it reaches the response.
 */
export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch (error) {
    return NextResponse.json({ error: `Invalid JSON body: ${error.message}` }, { status: 400 });
  }

  const accounts = normalizeAccounts(body);
  if (!accounts?.length) {
    return NextResponse.json({ error: "No accounts provided" }, { status: 400 });
  }

  const existingConnections = await getProviderConnections({ provider: "codebuddy-cn" });
  const existingIds = new Set(existingConnections.map((connection) => connection.id));

  const results = [];
  let success = 0;
  let failed = 0;

  for (let index = 0; index < accounts.length; index += 1) {
    const raw = accounts[index];
    const secrets = collectSecrets(raw);

    try {
      const normalized = normalizeCandidate(raw);
      if (!normalized.ok) throw new Error(normalized.error);

      const { candidate } = normalized;
      const created = await createProviderConnection({
        provider: "codebuddy-cn",
        authType: "oauth",
        accessToken: candidate.accessToken,
        refreshToken: candidate.refreshToken,
        tokenType: candidate.tokenType,
        scope: candidate.scope ?? undefined,
        expiresAt: candidate.expiresAt ?? undefined,
        email: candidate.email ?? undefined,
        displayName: candidate.displayName ?? undefined,
        providerSpecificData: candidate.providerSpecificData,
        testStatus: "active",
        isActive: true,
        lastRefreshAt: candidate.lastRefreshAt ?? undefined,
      });

      results.push({
        index,
        ok: true,
        id: created.id,
        updated: existingIds.has(created.id),
        expiresAt: candidate.expiresAt,
        expiredAtImport: candidate.expiredAtImport,
        expirySource: candidate.expirySource,
      });
      success += 1;
      existingIds.add(created.id);
    } catch (error) {
      results.push({ index, ok: false, error: redactMessage(error?.message, secrets) });
      failed += 1;
    }
  }

  return NextResponse.json({ success, failed, results });
}
