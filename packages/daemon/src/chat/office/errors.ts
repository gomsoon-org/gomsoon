export type OfficeExtension = "docx" | "xlsx" | "pptx";

export type OfficePreviewErrorCode =
  | "office_runtime_unavailable"
  | "office_file_encrypted"
  | "office_conversion_failed";

export class OfficePreviewError extends Error {
  readonly code: OfficePreviewErrorCode;
  readonly status: number;

  constructor(code: OfficePreviewErrorCode, message: string, status = code === "office_runtime_unavailable" ? 503 : 422) {
    super(message);
    this.name = "OfficePreviewError";
    this.code = code;
    this.status = status;
  }
}

export function isOfficeExtension(ext: string): ext is OfficeExtension {
  return ext === "docx" || ext === "xlsx" || ext === "pptx";
}
