import type { LibraryId } from "../api/generated.ts";

export const DRAGGED = "application/x-xotero-records";

// dragover can read the types of a drag but not its data.
const fromType = (library: LibraryId) => `application/x-xotero-library-${library}`;

export const markFrom = (transfer: DataTransfer, library: LibraryId) =>
  transfer.setData(fromType(library), library);

export const isFrom = (transfer: DataTransfer, library: LibraryId) =>
  transfer.types.includes(fromType(library));
