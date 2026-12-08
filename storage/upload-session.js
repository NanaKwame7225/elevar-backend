function isValidPartsManifest(parts, expectedCount) {
  return Array.isArray(parts) &&
    parts.length === expectedCount &&
    parts.every((part, index) => part && Number(part.PartNumber) === index + 1);
}

function writeChunk(stream, chunk) {
  return new Promise((resolve, reject) => {
    let callbackDone = false;
    let drainDone = true;
    let settled = false;
    const cleanup = () => {
      stream.removeListener('error', onError);
      stream.removeListener('drain', onDrain);
    };
    const finish = () => {
      if (!settled && callbackDone && drainDone) {
        settled = true;
        cleanup();
        resolve();
      }
    };
    const onError = err => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onDrain = () => { drainDone = true; finish(); };
    stream.once('error', onError);
    try {
      const accepted = stream.write(chunk, err => {
        if (err) return onError(err);
        callbackDone = true;
        finish();
      });
      if (!accepted) {
        drainDone = false;
        stream.once('drain', onDrain);
      }
    } catch (err) {
      onError(err);
    }
  });
}

function endUploadStream(stream) {
  return new Promise((resolve, reject) => {
    const cleanup = () => stream.removeListener('error', onError);
    const onError = err => { cleanup(); reject(err); };
    stream.once('error', onError);
    try {
      stream.end(() => { cleanup(); resolve(); });
    } catch (err) {
      onError(err);
    }
  });
}

module.exports = { writeChunk, endUploadStream, isValidPartsManifest };
