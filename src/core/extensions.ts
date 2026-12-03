/** @module @category Core - Extensions */
/** Replaces an extension in an array of extensions */
export function replaceExtension(
  extensions: Array<{ extensionType: number }>,
  extension: { extensionType: number },
): Array<{ extensionType: number }> {
  return extensions.map((ext) =>
    ext.extensionType === extension.extensionType ? extension : ext,
  );
}
