(function () {
  const supportedImageExtensions = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".svg", ".bmp"]);
  const mimeByExtension = new Map([
    [".jpg", "image/jpeg"],
    [".jpeg", "image/jpeg"],
    [".png", "image/png"],
    [".webp", "image/webp"],
    [".gif", "image/gif"],
    [".svg", "image/svg+xml"],
    [".bmp", "image/bmp"]
  ]);
  const zipLimit = 0xffffffff;

  const state = {
    files: [],
    results: [],
    sourceUrls: new Map(),
    resultUrls: new Set(),
    isWorking: false
  };

  const elements = {
    dropZone: document.getElementById("drop-zone"),
    browseButton: document.getElementById("browse-button"),
    fileInput: document.getElementById("file-input"),
    resizeRange: document.getElementById("resize-range"),
    resizeInput: document.getElementById("resize-input"),
    resizeButton: document.getElementById("resize-button"),
    clearButton: document.getElementById("clear-button"),
    downloadAllButton: document.getElementById("download-all-button"),
    sourceList: document.getElementById("source-list"),
    resultList: document.getElementById("result-list"),
    sourceCount: document.getElementById("source-count"),
    statusText: document.getElementById("status-text"),
    progressBar: document.getElementById("progress-bar")
  };

  elements.browseButton.addEventListener("click", () => elements.fileInput.click());
  elements.fileInput.addEventListener("change", () => {
    addFiles(Array.from(elements.fileInput.files));
    elements.fileInput.value = "";
  });

  elements.resizeRange.addEventListener("input", () => syncPercentage(elements.resizeRange.value));
  elements.resizeInput.addEventListener("input", () => syncPercentage(elements.resizeInput.value));
  elements.resizeInput.addEventListener("blur", () => syncPercentage(elements.resizeInput.value, true));
  elements.resizeButton.addEventListener("click", resizeSelectedImages);
  elements.clearButton.addEventListener("click", clearWorkspace);
  elements.downloadAllButton.addEventListener("click", downloadAllResults);

  ["dragenter", "dragover"].forEach((eventName) => {
    elements.dropZone.addEventListener(eventName, (event) => {
      event.preventDefault();
      elements.dropZone.classList.add("is-dragging");
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "copy";
      }
    });
  });

  ["dragleave", "drop"].forEach((eventName) => {
    elements.dropZone.addEventListener(eventName, () => {
      elements.dropZone.classList.remove("is-dragging");
    });
  });

  elements.dropZone.addEventListener("drop", async (event) => {
    event.preventDefault();
    const files = await collectDroppedFiles(event.dataTransfer);
    addFiles(files);
  });

  elements.dropZone.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      elements.fileInput.click();
    }
  });

  window.addEventListener("beforeunload", revokeAllUrls);

  function syncPercentage(rawValue, forceValidValue) {
    const numericValue = Number.parseInt(rawValue, 10);

    if (!Number.isFinite(numericValue)) {
      if (forceValidValue) {
        syncPercentage("50");
      }
      return;
    }

    const nextValue = clamp(numericValue, 1, 100);
    elements.resizeRange.value = String(nextValue);
    elements.resizeInput.value = String(nextValue);
    clearResults();
    render();
  }

  async function collectDroppedFiles(dataTransfer) {
    if (!dataTransfer) {
      return [];
    }

    const items = Array.from(dataTransfer.items || []);
    const entries = items
      .map((item) => (typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null))
      .filter(Boolean);

    if (!entries.length) {
      return Array.from(dataTransfer.files || []);
    }

    const nestedFiles = await Promise.all(entries.map(readEntry));
    return nestedFiles.flat();
  }

  function readEntry(entry) {
    if (entry.isFile) {
      return new Promise((resolve) => {
        entry.file((file) => resolve([file]), () => resolve([]));
      });
    }

    if (!entry.isDirectory) {
      return Promise.resolve([]);
    }

    const reader = entry.createReader();
    const batches = [];

    return new Promise((resolve) => {
      const readBatch = () => {
        reader.readEntries(async (entries) => {
          if (!entries.length) {
            const files = await Promise.all(batches.flat().map(readEntry));
            resolve(files.flat());
            return;
          }

          batches.push(entries);
          readBatch();
        }, () => resolve([]));
      };

      readBatch();
    });
  }

  function addFiles(files) {
    const imageFiles = files.filter(isSupportedImageFile);

    if (!imageFiles.length) {
      setStatus("No supported images found.");
      return;
    }

    const existingKeys = new Set(state.files.map(createFileKey));
    const newFiles = imageFiles.filter((file) => !existingKeys.has(createFileKey(file)));

    if (!newFiles.length) {
      setStatus("Those images are already selected.");
      return;
    }

    clearResults();
    state.files = state.files.concat(newFiles);
    setStatus(`${formatCount(newFiles.length, "image")} added.`);
    render();
    hydrateSourceDimensions(newFiles);
  }

  async function hydrateSourceDimensions(files) {
    await Promise.all(files.map(async (file) => {
      try {
        const dimensions = await readImageDimensions(file);
        file.previewMeta = dimensions;
        renderSources();
      } catch {
        file.previewMeta = null;
      }
    }));
  }

  async function resizeSelectedImages() {
    if (!state.files.length || state.isWorking) {
      return;
    }

    state.isWorking = true;
    clearResults();
    updateBusyState();
    showProgress(0);

    const percent = getResizePercentage();
    const results = [];
    const failures = [];

    for (let index = 0; index < state.files.length; index += 1) {
      const file = state.files[index];
      setStatus(`Resizing ${file.name} (${index + 1}/${state.files.length}).`);

      try {
        const result = await resizeImage(file, percent);
        results.push(result);
      } catch (error) {
        failures.push({
          id: createFileKey(file),
          sourceName: file.name,
          message: error instanceof Error ? error.message : "Resize failed."
        });
      }

      showProgress(Math.round(((index + 1) / state.files.length) * 100));
      renderResults(results, failures);
      await nextFrame();
    }

    state.results = results;
    state.failures = failures;
    state.isWorking = false;
    updateBusyState();
    hideProgress();
    setStatus(buildCompletionMessage(results.length, failures.length));
    render();
  }

  async function resizeImage(file, percent) {
    const image = await decodeImage(file);
    const sourceWidth = image.width;
    const sourceHeight = image.height;

    if (!sourceWidth || !sourceHeight) {
      closeImage(image);
      throw new Error("Image dimensions could not be read.");
    }

    const outputWidth = Math.max(1, Math.round(sourceWidth * (percent / 100)));
    const outputHeight = Math.max(1, Math.round(sourceHeight * (percent / 100)));
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");

    if (!context) {
      closeImage(image);
      throw new Error("Canvas is unavailable in this browser.");
    }

    canvas.width = outputWidth;
    canvas.height = outputHeight;
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(image, 0, 0, outputWidth, outputHeight);
    closeImage(image);

    const outputMime = getOutputMime(file);
    const blob = await canvasToBlob(canvas, outputMime, outputMime === "image/jpeg" || outputMime === "image/webp" ? 0.9 : undefined);
    const safeBlob = blob || await canvasToBlob(canvas, "image/png");

    if (!safeBlob) {
      throw new Error("Could not create the resized image.");
    }

    const finalMime = safeBlob.type || outputMime;
    const fileName = buildOutputName(file.name, percent, finalMime);
    const url = URL.createObjectURL(safeBlob);
    state.resultUrls.add(url);

    return {
      id: `${createFileKey(file)}-${percent}`,
      sourceName: file.name,
      fileName,
      blob: safeBlob,
      url,
      sourceSize: file.size,
      outputSize: safeBlob.size,
      sourceWidth,
      sourceHeight,
      outputWidth,
      outputHeight,
      mime: finalMime
    };
  }

  function decodeImage(file) {
    if ("createImageBitmap" in window) {
      return createImageBitmap(file, { imageOrientation: "from-image" }).catch(() => decodeImageElement(file));
    }

    return decodeImageElement(file);
  }

  function decodeImageElement(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const image = new Image();

      image.onload = () => {
        URL.revokeObjectURL(url);
        resolve(image);
      };

      image.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error("This image format is not supported by the browser."));
      };

      image.decoding = "async";
      image.src = url;
    });
  }

  async function readImageDimensions(file) {
    const image = await decodeImage(file);
    const dimensions = {
      width: image.width,
      height: image.height
    };
    closeImage(image);
    return dimensions;
  }

  function closeImage(image) {
    if (image && typeof image.close === "function") {
      image.close();
    }
  }

  function canvasToBlob(canvas, mimeType, quality) {
    return new Promise((resolve, reject) => {
      try {
        canvas.toBlob(resolve, mimeType, quality);
      } catch (error) {
        reject(error);
      }
    });
  }

  async function downloadAllResults() {
    if (!state.results.length || state.isWorking) {
      return;
    }

    state.isWorking = true;
    updateBusyState();
    setStatus("Creating ZIP file.");
    showProgress(100);

    try {
      const zipBlob = await createZip(state.results.map((result) => ({
        name: result.fileName,
        blob: result.blob
      })));
      downloadBlob(zipBlob, `resized-images-${getResizePercentage()}pct.zip`);
      setStatus(`${formatCount(state.results.length, "image")} packed into ZIP.`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "ZIP creation failed.");
    } finally {
      state.isWorking = false;
      updateBusyState();
      hideProgress();
    }
  }

  async function createZip(files) {
    if (files.length > 65535) {
      throw new Error("ZIP can include up to 65,535 images.");
    }

    const localChunks = [];
    const centralChunks = [];
    const encoder = new TextEncoder();
    const usedNames = new Map();
    let offset = 0;

    for (const file of files) {
      const fileName = getUniqueFileName(file.name, usedNames);
      const nameBytes = encoder.encode(fileName);
      const data = new Uint8Array(await file.blob.arrayBuffer());
      const crc = crc32(data);
      const time = getDosTimestamp(new Date());

      if (data.byteLength > zipLimit || offset > zipLimit) {
        throw new Error("ZIP is too large for this browser-only exporter.");
      }

      const localHeader = createLocalFileHeader(nameBytes, data.byteLength, crc, time);
      const centralHeader = createCentralDirectoryHeader(nameBytes, data.byteLength, crc, time, offset);

      localChunks.push(localHeader, nameBytes, data);
      centralChunks.push(centralHeader, nameBytes);

      offset += localHeader.byteLength + nameBytes.byteLength + data.byteLength;
    }

    const centralOffset = offset;
    const centralSize = centralChunks.reduce((total, chunk) => total + chunk.byteLength, 0);

    if (centralOffset > zipLimit || centralSize > zipLimit) {
      throw new Error("ZIP is too large for this browser-only exporter.");
    }

    const endRecord = createEndOfCentralDirectory(files.length, centralSize, centralOffset);
    return new Blob([...localChunks, ...centralChunks, endRecord], { type: "application/zip" });
  }

  function createLocalFileHeader(nameBytes, size, crc, time) {
    const header = new ArrayBuffer(30);
    const view = new DataView(header);

    view.setUint32(0, 0x04034b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, 0x0800, true);
    view.setUint16(8, 0, true);
    view.setUint16(10, time.time, true);
    view.setUint16(12, time.date, true);
    view.setUint32(14, crc, true);
    view.setUint32(18, size, true);
    view.setUint32(22, size, true);
    view.setUint16(26, nameBytes.byteLength, true);
    view.setUint16(28, 0, true);

    return new Uint8Array(header);
  }

  function createCentralDirectoryHeader(nameBytes, size, crc, time, offset) {
    const header = new ArrayBuffer(46);
    const view = new DataView(header);

    view.setUint32(0, 0x02014b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, 20, true);
    view.setUint16(8, 0x0800, true);
    view.setUint16(10, 0, true);
    view.setUint16(12, time.time, true);
    view.setUint16(14, time.date, true);
    view.setUint32(16, crc, true);
    view.setUint32(20, size, true);
    view.setUint32(24, size, true);
    view.setUint16(28, nameBytes.byteLength, true);
    view.setUint16(30, 0, true);
    view.setUint16(32, 0, true);
    view.setUint16(34, 0, true);
    view.setUint16(36, 0, true);
    view.setUint32(38, 0, true);
    view.setUint32(42, offset, true);

    return new Uint8Array(header);
  }

  function createEndOfCentralDirectory(fileCount, centralSize, centralOffset) {
    const record = new ArrayBuffer(22);
    const view = new DataView(record);

    view.setUint32(0, 0x06054b50, true);
    view.setUint16(4, 0, true);
    view.setUint16(6, 0, true);
    view.setUint16(8, fileCount, true);
    view.setUint16(10, fileCount, true);
    view.setUint32(12, centralSize, true);
    view.setUint32(16, centralOffset, true);
    view.setUint16(20, 0, true);

    return new Uint8Array(record);
  }

  function getDosTimestamp(date) {
    const year = Math.max(1980, date.getFullYear());

    return {
      time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
      date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
    };
  }

  function crc32(data) {
    let crc = 0xffffffff;

    for (let index = 0; index < data.length; index += 1) {
      crc = crcTable[(crc ^ data[index]) & 0xff] ^ (crc >>> 8);
    }

    return (crc ^ 0xffffffff) >>> 0;
  }

  const crcTable = (() => {
    const table = new Uint32Array(256);

    for (let index = 0; index < 256; index += 1) {
      let value = index;

      for (let bit = 0; bit < 8; bit += 1) {
        value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
      }

      table[index] = value >>> 0;
    }

    return table;
  })();

  function render() {
    renderSources();
    renderResults(state.results, state.failures || []);
    updateBusyState();
  }

  function renderSources() {
    elements.sourceCount.textContent = `${state.files.length} ${state.files.length === 1 ? "file" : "files"}`;
    elements.sourceList.classList.toggle("empty", state.files.length === 0);

    if (!state.files.length) {
      elements.sourceList.innerHTML = "<p>No images selected.</p>";
      return;
    }

    elements.sourceList.innerHTML = "";
    const fragment = document.createDocumentFragment();

    state.files.forEach((file) => {
      const card = document.createElement("article");
      card.className = "file-card";

      const previewUrl = getSourcePreviewUrl(file);
      const dimensions = file.previewMeta ? `${file.previewMeta.width}x${file.previewMeta.height}` : "Reading dimensions";

      card.innerHTML = `
        <div class="thumb"><img src="${previewUrl}" alt=""></div>
        <div class="file-meta">
          <p class="file-name" title="${escapeAttribute(file.name)}">${escapeHtml(file.name)}</p>
          <p class="file-detail">${dimensions} · ${formatBytes(file.size)}</p>
        </div>
      `;

      fragment.append(card);
    });

    elements.sourceList.append(fragment);
  }

  function renderResults(results = [], failures = []) {
    const hasOutput = results.length || failures.length;
    elements.resultList.classList.toggle("empty", !hasOutput);

    if (!hasOutput) {
      elements.resultList.innerHTML = "<p>No resized images yet.</p>";
      return;
    }

    elements.resultList.innerHTML = "";
    const fragment = document.createDocumentFragment();

    results.forEach((result) => {
      const card = document.createElement("article");
      card.className = "file-card";

      const saved = Math.max(0, result.sourceSize - result.outputSize);
      const savedText = result.sourceSize ? `${Math.round((saved / result.sourceSize) * 100)}% smaller` : "Resized";

      card.innerHTML = `
        <div class="thumb"><img src="${result.url}" alt=""></div>
        <div class="file-meta">
          <p class="file-name" title="${escapeAttribute(result.fileName)}">${escapeHtml(result.fileName)}</p>
          <p class="file-detail">${result.outputWidth}x${result.outputHeight} · ${formatBytes(result.outputSize)} · ${savedText}</p>
        </div>
        <button class="button button-secondary" type="button" data-download="${escapeAttribute(result.id)}">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 4.75v10m0 0 4-4m-4 4-4-4M5 19.25h14" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8"></path>
          </svg>
          Download
        </button>
      `;

      fragment.append(card);
    });

    failures.forEach((failure) => {
      const card = document.createElement("article");
      card.className = "file-card error-card";
      card.innerHTML = `
        <div class="file-meta">
          <p class="file-name" title="${escapeAttribute(failure.sourceName)}">${escapeHtml(failure.sourceName)}</p>
          <p class="file-detail">${escapeHtml(failure.message)}</p>
        </div>
      `;
      fragment.append(card);
    });

    elements.resultList.append(fragment);
    elements.resultList.querySelectorAll("[data-download]").forEach((button) => {
      button.addEventListener("click", () => {
        const result = state.results.find((item) => item.id === button.dataset.download);
        if (result) {
          downloadBlob(result.blob, result.fileName);
        }
      });
    });
  }

  function updateBusyState() {
    const hasFiles = state.files.length > 0;
    const hasResults = state.results.length > 0;

    elements.resizeButton.disabled = !hasFiles || state.isWorking;
    elements.clearButton.disabled = (!hasFiles && !hasResults) || state.isWorking;
    elements.downloadAllButton.disabled = !hasResults || state.isWorking;
    elements.resizeRange.disabled = state.isWorking;
    elements.resizeInput.disabled = state.isWorking;
    elements.browseButton.disabled = state.isWorking;
  }

  function clearWorkspace() {
    state.files = [];
    clearResults();
    revokeAllUrls();
    setStatus("Waiting for images.");
    render();
  }

  function clearResults() {
    state.results.forEach((result) => {
      URL.revokeObjectURL(result.url);
      state.resultUrls.delete(result.url);
    });
    state.results = [];
    state.failures = [];
  }

  function revokeAllUrls() {
    state.sourceUrls.forEach((url) => URL.revokeObjectURL(url));
    state.resultUrls.forEach((url) => URL.revokeObjectURL(url));
    state.sourceUrls.clear();
    state.resultUrls.clear();
  }

  function getSourcePreviewUrl(file) {
    const key = createFileKey(file);
    const existingUrl = state.sourceUrls.get(key);

    if (existingUrl) {
      return existingUrl;
    }

    const url = URL.createObjectURL(file);
    state.sourceUrls.set(key, url);
    return url;
  }

  function setStatus(message) {
    elements.statusText.textContent = message;
  }

  function showProgress(value) {
    elements.progressBar.hidden = false;
    elements.progressBar.value = value;
  }

  function hideProgress() {
    elements.progressBar.hidden = true;
    elements.progressBar.value = 0;
  }

  function downloadBlob(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");

    anchor.href = url;
    anchor.download = fileName;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();

    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function getResizePercentage() {
    return clamp(Number.parseInt(elements.resizeInput.value, 10) || 50, 1, 100);
  }

  function isSupportedImageFile(file) {
    if (file.type && file.type.startsWith("image/")) {
      return true;
    }

    return supportedImageExtensions.has(getExtension(file.name));
  }

  function getOutputMime(file) {
    const sourceMime = file.type || mimeByExtension.get(getExtension(file.name)) || "image/png";

    if (sourceMime === "image/jpeg" || sourceMime === "image/png" || sourceMime === "image/webp") {
      return sourceMime;
    }

    return "image/png";
  }

  function buildOutputName(fileName, percent, mimeType) {
    const extension = getExtensionForMime(mimeType);
    const baseName = fileName.replace(/\.[^.]+$/, "") || "image";
    return `${sanitizeFileName(baseName)}-${percent}pct${extension}`;
  }

  function getExtensionForMime(mimeType) {
    if (mimeType === "image/jpeg") {
      return ".jpg";
    }

    if (mimeType === "image/webp") {
      return ".webp";
    }

    return ".png";
  }

  function getExtension(fileName) {
    const match = fileName.toLowerCase().match(/\.[^.]+$/);
    return match ? match[0] : "";
  }

  function sanitizeFileName(fileName) {
    return fileName
      .trim()
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "") || "image";
  }

  function getUniqueFileName(fileName, usedNames) {
    const extension = getExtension(fileName);
    const baseName = extension ? fileName.slice(0, -extension.length) : fileName;
    let candidate = fileName;
    let suffix = 2;

    while (usedNames.has(candidate.toLowerCase())) {
      candidate = `${baseName}-${suffix}${extension}`;
      suffix += 1;
    }

    usedNames.set(candidate.toLowerCase(), true);
    return candidate;
  }

  function createFileKey(file) {
    return `${file.name}-${file.size}-${file.lastModified}`;
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) {
      return "0 B";
    }

    const units = ["B", "KB", "MB", "GB"];
    const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    const value = bytes / 1024 ** exponent;
    const precision = value >= 10 || exponent === 0 ? 0 : 1;

    return `${value.toFixed(precision)} ${units[exponent]}`;
  }

  function formatCount(count, singular) {
    return `${count} ${count === 1 ? singular : `${singular}s`}`;
  }

  function buildCompletionMessage(successCount, failureCount) {
    if (successCount && failureCount) {
      return `${formatCount(successCount, "image")} resized. ${formatCount(failureCount, "image")} failed.`;
    }

    if (successCount) {
      return `${formatCount(successCount, "image")} resized.`;
    }

    return "No images could be resized.";
  }

  function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }

  function nextFrame() {
    return new Promise((resolve) => requestAnimationFrame(resolve));
  }

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  function escapeAttribute(value) {
    return escapeHtml(value).replace(/`/g, "&#096;");
  }

  render();
})();
