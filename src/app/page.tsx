"use client";

import { useEffect, useRef, useState, type DragEvent } from "react";

const ACCEPTED_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
]);

const EXAMPLE_PROMPTS = [
  "Remove the background.",
  "Add a professional studio background.",
  "Improve lighting and image quality.",
];

const STEPS = [
  {
    title: "Upload an image.",
    detail: "Choose a PNG, JPG, or WebP file from your device.",
  },
  {
    title: "Describe your edit.",
    detail: "Write what should change, or start from an example prompt.",
  },
  {
    title: "Let AI transform it.",
    detail: "PixAgent sends the image and prompt to Cloudflare Workers AI and shows the edited result.",
  },
];

type SelectedImage = {
  file: File;
  name: string;
  url: string;
};

type EditedImage = {
  url: string;
  mimeType: string;
};

type PreparedImagePayload = {
  file: File;
  width?: number;
  height?: number;
};

const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
const MAX_MODEL_INPUT_DIMENSION = 511;
const MIN_OUTPUT_DIMENSION = 256;
const MAX_OUTPUT_DIMENSION = 1024;

function isSupportedImage(file: File) {
  if (ACCEPTED_TYPES.has(file.type)) {
    return true;
  }

  return /\.(png|jpe?g|webp)$/i.test(file.name);
}

function roundDimensionTo16(value: number) {
  const rounded = Math.round(value / 16) * 16;
  return Math.min(MAX_OUTPUT_DIMENSION, Math.max(MIN_OUTPUT_DIMENSION, rounded));
}

async function prepareImageForFlux(file: File): Promise<PreparedImagePayload> {
  const objectUrl = URL.createObjectURL(file);

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error("Could not decode image"));
      element.src = objectUrl;
    });

    const naturalWidth = img.naturalWidth;
    const naturalHeight = img.naturalHeight;

    if (!naturalWidth || !naturalHeight) {
      return { file };
    }

    const outputScale = Math.min(
      1,
      MAX_OUTPUT_DIMENSION / Math.max(naturalWidth, naturalHeight),
    );
    const outputWidth = roundDimensionTo16(naturalWidth * outputScale);
    const outputHeight = roundDimensionTo16(naturalHeight * outputScale);

    // Cloudflare FLUX.2 Klein 4B requires input images smaller than 512x512.
    if (
      naturalWidth <= MAX_MODEL_INPUT_DIMENSION &&
      naturalHeight <= MAX_MODEL_INPUT_DIMENSION
    ) {
      return { file, width: outputWidth, height: outputHeight };
    }

    const inputScale =
      MAX_MODEL_INPUT_DIMENSION / Math.max(naturalWidth, naturalHeight);
    const targetWidth = Math.max(1, Math.floor(naturalWidth * inputScale));
    const targetHeight = Math.max(1, Math.floor(naturalHeight * inputScale));

    const canvas = document.createElement("canvas");
    canvas.width = targetWidth;
    canvas.height = targetHeight;

    const context = canvas.getContext("2d");

    if (!context) {
      return { file, width: outputWidth, height: outputHeight };
    }

    context.drawImage(img, 0, 0, targetWidth, targetHeight);

    const outputType =
      file.type === "image/jpeg" || file.type === "image/jpg"
        ? "image/jpeg"
        : "image/png";

    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, outputType, 0.92);
    });

    if (!blob) {
      return { file, width: outputWidth, height: outputHeight };
    }

    const extension = outputType === "image/jpeg" ? "jpg" : "png";
    const resizedFile = new File([blob], `input.${extension}`, {
      type: outputType,
    });

    return {
      file: resizedFile,
      width: outputWidth,
      height: outputHeight,
    };
  } catch {
    return { file };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export default function Home() {
  const inputRef = useRef<HTMLInputElement>(null);
  const imageRef = useRef<SelectedImage | null>(null);
  const editedRef = useRef<EditedImage | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const requestIdRef = useRef(0);
  const [image, setImage] = useState<SelectedImage | null>(null);
  const [edited, setEdited] = useState<EditedImage | null>(null);
  const [prompt, setPrompt] = useState("");
  const [fileError, setFileError] = useState("");
  const [editError, setEditError] = useState("");
  const [isDragging, setIsDragging] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");

  useEffect(() => {
    return () => {
      abortRef.current?.abort();

      if (imageRef.current) {
        URL.revokeObjectURL(imageRef.current.url);
      }

      if (editedRef.current) {
        URL.revokeObjectURL(editedRef.current.url);
      }
    };
  }, []);

  const canGenerate = image !== null && prompt.trim().length > 0 && !isEditing;

  function openFilePicker() {
    inputRef.current?.click();
  }

  function clearEdited() {
    if (editedRef.current) {
      URL.revokeObjectURL(editedRef.current.url);
    }

    editedRef.current = null;
    setEdited(null);
  }

  function cancelEdit() {
    requestIdRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
  }

  function clearImage() {
    cancelEdit();

    if (imageRef.current) {
      URL.revokeObjectURL(imageRef.current.url);
    }

    imageRef.current = null;
    setImage(null);
    clearEdited();
    setEditError("");
    setStatusMessage("");
    setIsEditing(false);

    if (inputRef.current) {
      inputRef.current.value = "";
    }
  }

  function selectFile(file: File | undefined) {
    if (!file) {
      return;
    }

    if (!isSupportedImage(file)) {
      setFileError("Please choose a PNG, JPG, or WebP image.");
      return;
    }

    if (file.size > MAX_IMAGE_BYTES) {
      setFileError("That image is larger than 50 MB. Choose a smaller file.");
      return;
    }

    cancelEdit();
    setIsEditing(false);
    clearEdited();
    setEditError("");
    setStatusMessage("");

    if (imageRef.current) {
      URL.revokeObjectURL(imageRef.current.url);
    }

    const nextImage = {
      file,
      name: file.name,
      url: URL.createObjectURL(file),
    };

    imageRef.current = nextImage;
    setImage(nextImage);
    setFileError("");
    setStatusMessage("");
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setIsDragging(false);
    selectFile(event.dataTransfer.files[0]);
  }

  function downloadEdited() {
    if (!edited) {
      return;
    }

    const extension =
      edited.mimeType === "image/jpeg"
        ? "jpg"
        : edited.mimeType === "image/webp"
          ? "webp"
          : "png";
    const link = document.createElement("a");
    link.href = edited.url;
    link.download = `pixagent-edit.${extension}`;
    link.click();
  }

  async function handleGenerate() {
    if (!image || prompt.trim().length === 0 || isEditing) {
      return;
    }

    const requestId = ++requestIdRef.current;
    const controller = new AbortController();
    abortRef.current?.abort();
    abortRef.current = controller;

    setIsEditing(true);
    setEditError("");
    setStatusMessage("Editing your image. This can take up to a minute.");

    const prepared = await prepareImageForFlux(image.file);

    if (requestId !== requestIdRef.current) {
      return;
    }

    const body = new FormData();
    body.append("image", prepared.file, prepared.file.name);
    body.append("prompt", prompt.trim());

    if (prepared.width && prepared.height) {
      body.append("width", String(prepared.width));
      body.append("height", String(prepared.height));
    }

    try {
      const response = await fetch("/api/edit", {
        method: "POST",
        body,
        signal: controller.signal,
      });
      const contentType = response.headers.get("content-type") ?? "";

      if (!response.ok || !contentType.startsWith("image/")) {
        let message = "The edit could not be completed. Try again.";

        if (contentType.includes("application/json")) {
          const data = (await response.json()) as { error?: unknown };

          if (typeof data.error === "string" && data.error.trim()) {
            message = data.error;
          }
        }

        if (requestId !== requestIdRef.current) {
          return;
        }

        setEditError(message);
        setStatusMessage("");
        return;
      }

      const blob = await response.blob();

      if (requestId !== requestIdRef.current) {
        return;
      }

      const url = URL.createObjectURL(blob);
      const nextEdited = {
        url,
        mimeType: contentType.split(";")[0] || "image/png",
      };

      if (editedRef.current) {
        URL.revokeObjectURL(editedRef.current.url);
      }

      editedRef.current = nextEdited;
      setEdited(nextEdited);
      setStatusMessage("Edit ready. Download it, or try another prompt.");
      document.getElementById("preview")?.scrollIntoView({
        behavior: "smooth",
        block: "start",
      });
    } catch (error) {
      if (requestId !== requestIdRef.current) {
        return;
      }

      if (error instanceof DOMException && error.name === "AbortError") {
        return;
      }

      setEditError("The edit request did not finish. Check your connection and try again.");
      setStatusMessage("");
    } finally {
      if (requestId === requestIdRef.current) {
        setIsEditing(false);
      }
    }
  }

  return (
    <div className="relative flex flex-1 flex-col overflow-hidden">
      <div className="pointer-events-none absolute inset-0">
        <div className="absolute -top-32 left-1/2 h-80 w-[42rem] -translate-x-1/2 rounded-full bg-violet-600/20 blur-3xl" />
        <div className="absolute top-80 -right-24 h-72 w-72 rounded-full bg-blue-600/15 blur-3xl" />
      </div>

      <header className="sticky top-0 z-20 border-b border-white/10 bg-[#07080d]/80 backdrop-blur-md">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <a href="#top" className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500 to-blue-500 text-sm font-bold text-white">
              P
            </span>
            <span className="text-lg font-semibold tracking-tight">PixAgent</span>
          </a>

          <nav className="flex flex-wrap items-center gap-x-6 gap-y-3 text-sm text-zinc-300">
            <a href="#editor" className="transition hover:text-white">
              Features
            </a>
            <a href="#how-it-works" className="transition hover:text-white">
              How It Works
            </a>
            <a
              href="#editor"
              className="inline-flex items-center justify-center rounded-full bg-gradient-to-r from-violet-500 to-blue-500 px-4 py-2 font-semibold text-white transition hover:brightness-110"
            >
              Get Started
            </a>
          </nav>
        </div>
      </header>

      <main id="top" className="relative z-10 mx-auto flex w-full max-w-6xl flex-1 flex-col px-4 sm:px-6">
        <section className="flex flex-col items-center px-2 py-16 text-center sm:py-24">
          <p className="rounded-full border border-white/10 bg-white/5 px-3 py-1 text-xs font-medium tracking-wide text-violet-200">
            AI-powered image editing
          </p>
          <h1 className="mt-6 max-w-3xl text-4xl font-semibold tracking-tight text-white sm:text-6xl sm:leading-tight">
            Your Images.{" "}
            <span className="bg-gradient-to-r from-violet-300 to-blue-300 bg-clip-text text-transparent">
              Reimagined by AI.
            </span>
          </h1>
          <p className="mt-5 max-w-xl text-base leading-7 text-zinc-400 sm:text-lg">
            Describe your vision. Let PixAgent transform your images.
          </p>
          <a
            href="#editor"
            className="mt-8 inline-flex items-center justify-center rounded-full bg-gradient-to-r from-violet-500 to-blue-500 px-6 py-3 text-sm font-semibold text-white shadow-lg shadow-violet-500/20 transition hover:brightness-110"
          >
            Start Editing
          </a>
        </section>

        <section id="editor" className="scroll-mt-24 pb-8">
          <div className="rounded-3xl border border-white/10 bg-[#101218]/90 p-5 shadow-2xl shadow-black/40 sm:p-8">
            <div className="mb-6">
              <h2 className="text-2xl font-semibold tracking-tight text-white">
                Image editor
              </h2>
              <p className="mt-2 text-sm leading-6 text-zinc-400">
                Add an image, then describe the change you want. Generate Edit
                sends both to Cloudflare Workers AI and shows the result below.
              </p>
            </div>

            <input
              ref={inputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp"
              className="sr-only"
              onChange={(event) => selectFile(event.target.files?.[0])}
            />

            <div
              onDragOver={(event) => {
                event.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={handleDrop}
              className={`flex min-h-64 flex-col items-center justify-center rounded-2xl border border-dashed px-6 py-8 text-center transition ${
                isDragging
                  ? "border-violet-400 bg-violet-500/10"
                  : "border-white/15 bg-black/30"
              }`}
            >
              {image ? (
                <div className="flex w-full flex-col items-center gap-4">
                  {/* Local previews use a blob URL, which next/image does not accept. */}
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={image.url}
                    alt={`Selected image: ${image.name}`}
                    className="max-h-72 w-full rounded-xl object-contain"
                  />
                  <p className="max-w-full truncate text-sm text-zinc-300">
                    {image.name}
                  </p>
                  <p className="text-xs text-zinc-500">
                    Drop another file here to replace this image.
                  </p>
                  <div className="flex flex-wrap items-center justify-center gap-3">
                    <button
                      type="button"
                      onClick={openFilePicker}
                      className="rounded-full border border-white/15 px-4 py-2 text-sm font-medium text-white transition hover:bg-white/10"
                    >
                      Replace image
                    </button>
                    <button
                      type="button"
                      onClick={clearImage}
                      className="rounded-full border border-white/15 px-4 py-2 text-sm font-medium text-zinc-300 transition hover:bg-white/10 hover:text-white"
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={openFilePicker}
                  className="max-w-md rounded-2xl px-4 py-6 transition hover:bg-white/[0.03]"
                >
                  <p className="text-base font-medium text-white">
                    Drag and drop an image here
                  </p>
                  <p className="mt-2 text-sm leading-6 text-zinc-400">
                    or click to browse. PNG, JPG, and WebP are supported.
                  </p>
                </button>
              )}
            </div>

            {fileError ? (
              <p className="mt-3 text-sm text-rose-300" role="alert">
                {fileError}
              </p>
            ) : null}

            <label htmlFor="edit-prompt" className="mt-6 block text-sm font-medium text-zinc-200">
              Edit prompt
            </label>
            <textarea
              id="edit-prompt"
              value={prompt}
              onChange={(event) => {
                setPrompt(event.target.value);
                setEditError("");
                setStatusMessage("");
              }}
              rows={4}
              placeholder="Describe how you want to edit your image..."
              className="mt-2 w-full resize-y rounded-2xl border border-white/10 bg-black/40 px-4 py-3 text-sm leading-6 text-white outline-none transition placeholder:text-zinc-500 focus:border-violet-400"
            />

            <div className="mt-4 flex flex-wrap gap-2">
              {EXAMPLE_PROMPTS.map((example) => {
                const isActive = prompt === example;

                return (
                  <button
                    key={example}
                    type="button"
                    onClick={() => {
                      setPrompt(example);
                      setEditError("");
                      setStatusMessage("");
                    }}
                    className={`rounded-full border px-3 py-1.5 text-left text-sm transition ${
                      isActive
                        ? "border-violet-400 bg-violet-500/15 text-violet-100"
                        : "border-white/10 bg-white/5 text-zinc-300 hover:border-violet-400/60 hover:text-white"
                    }`}
                  >
                    {example}
                  </button>
                );
              })}
            </div>

            <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-center">
              <button
                type="button"
                onClick={handleGenerate}
                disabled={!canGenerate}
                aria-busy={isEditing}
                className="inline-flex items-center justify-center rounded-full bg-gradient-to-r from-violet-500 to-blue-500 px-6 py-3 text-sm font-semibold text-white transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:brightness-100"
              >
                {isEditing ? "Editing…" : "Generate Edit"}
              </button>
              <p className="text-sm text-zinc-500">
                {isEditing
                  ? "Editing your image. This usually takes under a minute."
                  : "The button stays off until both an image and a prompt are added."}
              </p>
            </div>

            {editError ? (
              <p
                className="mt-4 rounded-2xl border border-rose-400/30 bg-rose-500/10 px-4 py-3 text-sm leading-6 text-rose-100"
                role="alert"
              >
                {editError}
              </p>
            ) : null}

            {statusMessage ? (
              <p
                className="mt-4 rounded-2xl border border-blue-400/20 bg-blue-500/10 px-4 py-3 text-sm leading-6 text-blue-100"
                role="status"
              >
                {statusMessage}
              </p>
            ) : null}
          </div>
        </section>

        <section id="preview" className="scroll-mt-24 py-8" aria-labelledby="preview-heading">
          <h2 id="preview-heading" className="text-2xl font-semibold tracking-tight text-white">
            Preview
          </h2>
          <p className="mt-2 text-sm text-zinc-400">
            Compare the original with the edited result.
          </p>

          <div className="mt-6 grid gap-4 md:grid-cols-2">
            <article className="rounded-3xl border border-white/10 bg-[#101218] p-5">
              <h3 className="text-sm font-medium tracking-wide text-zinc-300">
                Original image
              </h3>
              <div className="mt-4 flex min-h-64 items-center justify-center rounded-2xl border border-white/10 bg-black/30 p-4">
                {image ? (
                  // Local previews use a blob URL, which next/image does not accept.
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={image.url}
                    alt={`Original image: ${image.name}`}
                    className="max-h-80 w-full object-contain"
                  />
                ) : (
                  <p className="max-w-xs text-center text-sm leading-6 text-zinc-500">
                    Upload an image to see it here.
                  </p>
                )}
              </div>
            </article>

            <article className="rounded-3xl border border-white/10 bg-[#101218] p-5">
              <h3 className="text-sm font-medium tracking-wide text-zinc-300">
                Edited image
              </h3>
              <div className="mt-4 flex min-h-64 flex-col items-center justify-center gap-4 rounded-2xl border border-dashed border-white/15 bg-black/30 p-4">
                {edited ? (
                  <>
                    {/* Edited results use a blob URL, which next/image does not accept. */}
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={edited.url}
                      alt="Edited image"
                      className="max-h-80 w-full object-contain"
                    />
                    <button
                      type="button"
                      onClick={downloadEdited}
                      className="rounded-full border border-white/15 px-4 py-2 text-sm font-medium text-white transition hover:bg-white/10"
                    >
                      Download
                    </button>
                  </>
                ) : (
                  <p className="max-w-xs text-center text-sm leading-6 text-zinc-500">
                    {isEditing
                      ? "Creating your edit. The result will appear here when it is ready."
                      : "Generate an edit to see the result here."}
                  </p>
                )}
              </div>
            </article>
          </div>
        </section>

        <section id="how-it-works" className="scroll-mt-24 py-12 sm:py-16">
          <h2 className="text-2xl font-semibold tracking-tight text-white sm:text-3xl">
            How it works
          </h2>
          <div className="mt-6 grid gap-4 md:grid-cols-3">
            {STEPS.map((step, index) => (
              <article
                key={step.title}
                className="rounded-3xl border border-white/10 bg-[#101218] p-6 transition hover:-translate-y-1 hover:border-violet-400/40"
              >
                <span className="flex h-10 w-10 items-center justify-center rounded-full bg-gradient-to-br from-violet-500 to-blue-500 text-sm font-semibold text-white">
                  {index + 1}
                </span>
                <h3 className="mt-4 text-lg font-semibold text-white">{step.title}</h3>
                <p className="mt-2 text-sm leading-6 text-zinc-400">{step.detail}</p>
              </article>
            ))}
          </div>
        </section>
      </main>
    </div>
  );
}
