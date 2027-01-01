// Decodes pictures away from the page where there is no ImageDecoder, so scrolling goes on.
onmessage = async ({ data: { id, blob, options } }: MessageEvent<{ id: number; blob: Blob; options: ImageBitmapOptions }>) => {
  try {
    const picture = await createImageBitmap(blob, options);
    postMessage({ id, picture }, { transfer: [picture] });
  } catch { postMessage({ id }); }
};

export {};
