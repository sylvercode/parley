// Azure OpenAI / Microsoft Foundry compatibility for the "openai" provider.
//   OPENAI_AUTH_HEADER=api-key  -> send the key as `api-key: <key>` instead of `Authorization: Bearer <key>`
//   OPENAI_API_VERSION=<version> -> append `?api-version=<version>` to every request
// With neither set, requests are untouched (plain OpenAI, or Foundry's /openai/v1 endpoint).
export function withOpenAIAuth(fetchImpl = fetch, { authHeader, apiVersion } = {}) {
  const useApiKey = String(authHeader || '').toLowerCase() === 'api-key';
  if (!useApiKey && !apiVersion) return fetchImpl;
  return (url, init = {}) => {
    let target = String(url);
    if (apiVersion && !/[?&]api-version=/.test(target)) {
      target += `${target.includes('?') ? '&' : '?'}api-version=${encodeURIComponent(apiVersion)}`;
    }
    if (!useApiKey) return fetchImpl(target, init);
    const headers = new Headers(init.headers || {});
    const bearer = headers.get('authorization');
    if (bearer) {
      headers.delete('authorization');
      headers.set('api-key', bearer.replace(/^Bearer\s+/i, ''));
    }
    return fetchImpl(target, { ...init, headers });
  };
}
