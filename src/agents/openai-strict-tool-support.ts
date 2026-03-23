function getHeaderValue(
  headers: Record<string, string> | undefined,
  headerName: string,
): string | undefined {
  if (!headers) {
    return undefined;
  }
  const target = headerName.toLowerCase();
  let matchedValue: string | undefined;
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === target) {
      matchedValue = value;
    }
  }
  return matchedValue;
}

export function isOpenRouterBaseUrl(baseUrl: unknown): boolean {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) {
    return false;
  }
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "openrouter.ai" || host === "api.openrouter.ai";
  } catch {
    return false;
  }
}

function routesOpenRouterToProvider(
  model: {
    compat?: unknown;
  },
  providerId: string,
): boolean {
  const compat =
    model.compat && typeof model.compat === "object" && !Array.isArray(model.compat)
      ? (model.compat as { openRouterRouting?: unknown })
      : undefined;
  const routing =
    compat?.openRouterRouting &&
    typeof compat.openRouterRouting === "object" &&
    !Array.isArray(compat.openRouterRouting)
      ? (compat.openRouterRouting as { providers?: unknown })
      : undefined;
  return (
    Array.isArray(routing?.providers) &&
    routing.providers.some(
      (value) => typeof value === "string" && value.trim().toLowerCase() === providerId,
    )
  );
}

export function hasOpenRouterStrictToolSupportRoute(model: {
  baseUrl?: unknown;
  compat?: unknown;
  id?: unknown;
  headers?: unknown;
}): boolean {
  if (!isOpenRouterBaseUrl(model.baseUrl)) {
    return false;
  }

  const modelId = typeof model.id === "string" ? model.id.trim().toLowerCase() : "";
  if (modelId.startsWith("openai/") || routesOpenRouterToProvider(model, "openai")) {
    return true;
  }
  if (!modelId.startsWith("anthropic/") && !routesOpenRouterToProvider(model, "anthropic")) {
    return false;
  }

  const anthropicBetaHeader = getHeaderValue(
    model.headers && typeof model.headers === "object" && !Array.isArray(model.headers)
      ? (model.headers as Record<string, string>)
      : undefined,
    "x-anthropic-beta",
  );
  return (
    anthropicBetaHeader
      ?.split(",")
      .some((value) => value.trim() === "structured-outputs-2025-11-13") === true
  );
}
