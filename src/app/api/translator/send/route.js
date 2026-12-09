import { getProviderConnections, updateProviderConnection } from "@/lib/localDb.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy.js";
import { getExecutor } from "open-sse/index.js";
import { serializeRefresh } from "open-sse/services/refreshSerializer.js";
import { sanitizeErrorMessage } from "open-sse/utils/error.js";

async function persistRefreshedCredentials(connection, newCredentials) {
  const updateData = {};

  if (newCredentials.accessToken) updateData.accessToken = newCredentials.accessToken;
  if (newCredentials.refreshToken) updateData.refreshToken = newCredentials.refreshToken;
  if (newCredentials.idToken) updateData.idToken = newCredentials.idToken;
  if (newCredentials.lastRefreshAt) updateData.lastRefreshAt = newCredentials.lastRefreshAt;
  if (newCredentials.expiresIn) {
    updateData.expiresIn = newCredentials.expiresIn;
    updateData.expiresAt = new Date(Date.now() + newCredentials.expiresIn * 1000).toISOString();
  } else if (newCredentials.expiresAt) {
    updateData.expiresAt = newCredentials.expiresAt;
  }

  const providerSpecificUpdates = {
    ...(newCredentials.providerSpecificData || {}),
    ...(newCredentials.copilotToken ? { copilotToken: newCredentials.copilotToken } : null),
    ...(newCredentials.copilotTokenExpiresAt ? { copilotTokenExpiresAt: newCredentials.copilotTokenExpiresAt } : null)
  };
  if (Object.keys(providerSpecificUpdates).length > 0) {
    updateData.providerSpecificData = {
      ...(connection.providerSpecificData || {}),
      ...providerSpecificUpdates
    };
  }

  if (Object.keys(updateData).length > 0) {
    await updateProviderConnection(connection.id, updateData);
  }
}

export async function POST(request) {
  try {
    const { provider, model, body } = await request.json();

    if (!provider || !model || !body) {
      return Response.json({ success: false, error: "provider, model, and body required" }, { status: 400 });
    }

    const connections = await getProviderConnections({ provider });
    const connection = connections.find((c) => c.isActive !== false);
    if (!connection) {
      return Response.json({ success: false, error: `No active connection for provider: ${provider}` }, { status: 400 });
    }
    const resolvedProxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
    const proxyOptions = {
      connectionProxyEnabled: resolvedProxy.connectionProxyEnabled === true,
      connectionProxyUrl: resolvedProxy.connectionProxyUrl || "",
      connectionNoProxy: resolvedProxy.connectionNoProxy || "",
      vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
      strictProxy: resolvedProxy.strictProxy === true,
      disableEnvProxy: resolvedProxy.disableEnvProxy === true
    };

    const credentials = {
      apiKey: connection.apiKey,
      accessToken: connection.accessToken,
      refreshToken: connection.refreshToken,
      idToken: connection.idToken,
      lastRefreshAt: connection.lastRefreshAt,
      connectionId: connection.id,
      copilotToken: connection.providerSpecificData?.copilotToken,
      copilotTokenExpiresAt: connection.providerSpecificData?.copilotTokenExpiresAt,
      projectId: connection.projectId,
      providerSpecificData: {
        ...(connection.providerSpecificData || {}),
        ...proxyOptions
      }
    };

    const executor = getExecutor(provider);
    const stream = body.stream !== false;

    let { response } = await executor.execute({ model, body, stream, credentials, proxyOptions });

    // Auto-refresh token on 401/403 and retry (same as chatCore.js).
    //
    // This path used to call `executor.refreshCredentials` bare: no sibling-
    // rotation adoption, no per-credential dedup, and — because the provider
    // was missing from ROTATION_LOCK_GROUP — no serialization. A translator
    // request refreshing the same connection as a background tick or a
    // dashboard poll therefore spent the single-use refresh token twice and
    // had the issuer revoke the whole grant family. Going through
    // `serializeRefresh` puts this spend on the same process-wide lane as
    // every other entry, and re-reading the row afterwards lets a rotation
    // that won the race be adopted instead of re-spent.
    if (response.status === 401 || response.status === 403) {
      const newCredentials = await serializeRefresh(provider, async () => {
        const current = (await getProviderConnections({ provider })).find((c) => c.id === connection.id);
        if (current && current.refreshToken !== connection.refreshToken && current.accessToken) {
          console.info(`[Translator] ${provider}: adopting a sibling rotation instead of spending again`);
          return { accessToken: current.accessToken, refreshToken: current.refreshToken, expiresAt: current.expiresAt };
        }
        return executor.refreshCredentials(credentials, console, proxyOptions);
      });
      if (newCredentials?.accessToken || newCredentials?.copilotToken) {
        Object.assign(credentials, newCredentials);
        await persistRefreshedCredentials(connection, newCredentials);
        ({ response } = await executor.execute({ model, body, stream, credentials, proxyOptions }));
      }
    }

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`[Translator] Provider error ${response.status}:`, errorText.slice(0, 500));
      return Response.json({ success: false, error: `Provider error: ${response.status}`, details: errorText }, { status: response.status });
    }

    return new Response(response.body, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive"
      }
    });
  } catch (error) {
    const message = sanitizeErrorMessage(error?.message || "Translator request failed");
    console.error(`[Translator] Send error: ${message}`);
    return Response.json({ success: false, error: message }, { status: 500 });
  }
}