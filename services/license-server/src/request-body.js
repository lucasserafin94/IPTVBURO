/** Reads a request stream without allowing a chunked body to bypass the declared-length check. */
export async function readTextWithinLimit(request, maximumBytes) {
  if (declaredBodyExceeds(request, maximumBytes)) return null;
  if (!request.body) return '';

  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytesRead = 0;
  let text = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytesRead += value.byteLength;
    if (bytesRead > maximumBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

function declaredBodyExceeds(request, maximumBytes) {
  const raw = request.headers.get('content-length');
  if (raw === null) return false;
  const declared = Number(raw);
  return Number.isFinite(declared) && declared > maximumBytes;
}
