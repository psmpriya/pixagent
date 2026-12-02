const CLOUDFLARE_MODEL = "@cf/black-forest-labs/flux-2-klein-4b";
const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4/accounts";

const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
const MAX_PROMPT_LENGTH = 32000;
const MIN_OUTPUT_DIMENSION = 256;
const MAX_OUTPUT_DIMENSION = 1920;
const REQUEST_TIMEOUT_MS = 110_000;

export const maxDuration = 120;

type AcceptedImage = {
  mime: "image/png" | "image/jpeg" | "image/webp";
  extension: "png" | "jpg" | "webp";
};

type CloudflareErrorItem = {
  code?: number;
  message?: string;
};

type CloudflareRunResponse = {
  success?: boolean;
  result?: {
    image?: string;
  } | null;
  errors?: CloudflareErrorItem[];
};

function jsonError(message: string, status: number) {
  return Response.json(
    { error: message },
    { status, headers: { "Cache-Control": "no-store" } },
  );
}

function resolveImageType(file: File): AcceptedImage | null {
  const type = file.type.toLowerCase();

  if (type === "image/png") {
    return { mime: "image/png", extension: "png" };
  }

  if (type === "image/jpeg" || type === "image/jpg") {
    return { mime: "image/jpeg", extension: "jpg" };
  }

  if (type === "image/webp") {
    return { mime: "image/webp", extension: "webp" };
  }

  const name = file.name.toLowerCase();

  if (name.endsWith(".png")) {
    return { mime: "image/png", extension: "png" };
  }

  if (name.endsWith(".jpg") || name.endsWith(".jpeg")) {
    return { mime: "image/jpeg", extension: "jpg" };
  }

  if (name.endsWith(".webp")) {
    return { mime: "image/webp", extension: "webp" };
  }

  return null;
}

function parseOptionalDimension(value: FormDataEntryValue | null): number | null {
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }

  const parsed = Number.parseInt(value.trim(), 10);

  if (
    !Number.isFinite(parsed) ||
    parsed < MIN_OUTPUT_DIMENSION ||
    parsed > MAX_OUTPUT_DIMENSION
  ) {
    return null;
  }

  return parsed;
}

function detectImageMime(bytes: Uint8Array): string {
  // PNG: 89 50 4E 47
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }

  // JPEG: FF D8 FF
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }

  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }

  return "image/png";
}

function sanitizeDetail(detail: string, secrets: string[]): string {
  let sanitized = detail;

  for (const secret of secrets) {
    if (secret) {
      sanitized = sanitized.split(secret).join("[redacted]");
    }
  }

  return sanitized
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

function mapCloudflareError(
  status: number,
  errors: CloudflareErrorItem[] | undefined,
  secrets: string[],
): { message: string; status: number } {
  const primaryError = errors?.[0];
  const code = primaryError?.code;
  const rawMessage =
    typeof primaryError?.message === "string" ? primaryError.message : "";
  const safeDetail = sanitizeDetail(rawMessage, secrets);

  if (status === 401 || status === 403 || code === 10000 || code === 9109) {
    return {
      message:
        "Cloudflare rejected the server credentials. Check CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.",
      status: 502,
    };
  }

  if (
    status === 429 ||
    /quota|neuron|daily limit|rate limit|too many requests|exceeded|exhausted|capacity/i.test(
      rawMessage,
    )
  ) {
    return {
      message:
        "Cloudflare Workers AI free quota or rate limit was reached. Please wait a bit or try again after your daily limit resets.",
      status: 429,
    };
  }

  if (
    code === 3030 ||
    /flagged|safety|moderation|nsfw/i.test(rawMessage)
  ) {
    return {
      message:
        "The edit was blocked by Cloudflare content safety filters. Try a different prompt or image.",
      status: 400,
    };
  }

  if (status >= 400 && status < 500) {
    if (
      safeDetail &&
      !/api key|token|authorization|bearer|account/i.test(safeDetail)
    ) {
      return {
        message: `Cloudflare Workers AI could not edit this image. ${safeDetail}`,
        status,
      };
    }

    return {
      message:
        "Cloudflare Workers AI could not edit this image. Try a different image or a clearer prompt.",
      status,
    };
  }

  return {
    message:
      "Cloudflare Workers AI could not complete the edit right now. Please try again in a moment.",
    status: 502,
  };
}

export async function POST(request: Request) {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim();

  if (!accountId || !apiToken) {
    return jsonError(
      "Cloudflare Workers AI is not configured on the server.",
      500,
    );
  }

  let formData: FormData;

  try {
    formData = await request.formData();
  } catch {
    return jsonError(
      "The upload could not be read. Try a smaller PNG, JPG, or WebP image.",
      400,
    );
  }

  const promptValue = formData.get("prompt");
  const imageValue = formData.get("image");
  const width = parseOptionalDimension(formData.get("width"));
  const height = parseOptionalDimension(formData.get("height"));
  const prompt = typeof promptValue === "string" ? promptValue.trim() : "";

  if (!prompt) {
    return jsonError("Add an editing prompt before generating.", 400);
  }

  if (prompt.length > MAX_PROMPT_LENGTH) {
    return jsonError(
      "The prompt is too long. Shorten it and try again.",
      400,
    );
  }

  if (!(imageValue instanceof File)) {
    return jsonError("Choose an image before generating.", 400);
  }

  const accepted = resolveImageType(imageValue);

  if (!accepted) {
    return jsonError("Please choose a PNG, JPG, or WebP image.", 400);
  }

  if (imageValue.size === 0) {
    return jsonError(
      "That image file is empty. Choose a different file.",
      400,
    );
  }

  if (imageValue.size > MAX_IMAGE_BYTES) {
    return jsonError(
      "That image is larger than 50 MB. Choose a smaller file.",
      413,
    );
  }

  const cfForm = new FormData();
  cfForm.append("prompt", prompt);
  cfForm.append("input_image_0", imageValue, `source.${accepted.extension}`);

  if (width !== null && height !== null) {
    cfForm.append("width", String(width));
    cfForm.append("height", String(height));
  }

  const endpoint = `${CLOUDFLARE_API_BASE}/${encodeURIComponent(accountId)}/ai/run/${CLOUDFLARE_MODEL}`;

  let cfResponse: Response;

  try {
    cfResponse = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiToken}`,
      },
      body: cfForm,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const isTimeout =
      error instanceof DOMException &&
      (error.name === "TimeoutError" || error.name === "AbortError");

    if (isTimeout) {
      return jsonError(
        "Cloudflare Workers AI took too long to respond. Please try again.",
        504,
      );
    }

    console.error(
      "Cloudflare Workers AI request failed",
      error instanceof Error ? error.name : "unknown",
    );
    return jsonError(
      "Could not reach Cloudflare Workers AI. Check your connection and try again.",
      502,
    );
  }

  const responseContentType =
    cfResponse.headers.get("content-type")?.toLowerCase() ?? "";

  if (cfResponse.ok && responseContentType.startsWith("image/")) {
    const arrayBuffer = await cfResponse.arrayBuffer();

    if (arrayBuffer.byteLength === 0) {
      return jsonError("Cloudflare Workers AI returned an empty image.", 502);
    }

    const mime = responseContentType.split(";")[0] || "image/png";

    return new Response(arrayBuffer, {
      status: 200,
      headers: {
        "Content-Type": mime,
        "Cache-Control": "no-store",
      },
    });
  }

  let payload: CloudflareRunResponse | null = null;

  try {
    const rawText = await cfResponse.text();
    payload = JSON.parse(rawText) as CloudflareRunResponse;
  } catch {
    payload = null;
  }

  if (!cfResponse.ok || payload?.success === false) {
    const mapped = mapCloudflareError(cfResponse.status, payload?.errors, [
      accountId,
      apiToken,
    ]);

    console.error("Cloudflare Workers AI image edit failed", {
      status: cfResponse.status,
      code: payload?.errors?.[0]?.code,
    });

    return jsonError(mapped.message, mapped.status);
  }

  const encoded = payload?.result?.image;

  if (typeof encoded !== "string" || !encoded.trim()) {
    return jsonError(
      "Cloudflare Workers AI did not return an edited image.",
      502,
    );
  }

  const cleanBase64 = encoded.replace(
    /^data:image\/[a-zA-Z0-9.+-]+;base64,/,
    "",
  );
  const bytes = Buffer.from(cleanBase64, "base64");

  if (bytes.length === 0) {
    return jsonError("Cloudflare Workers AI returned an empty image.", 502);
  }

  const uint8 = new Uint8Array(bytes);

  return new Response(uint8, {
    status: 200,
    headers: {
      "Content-Type": detectImageMime(uint8),
      "Cache-Control": "no-store",
    },
  });
}
