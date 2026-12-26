import Foundation

enum FileKind {
  /// What the Mac takes (src/utils/uploadTypes.ts): change both together.
  private static let taken = Set("bmp css csv doc docx gif go heic heif htm html hwp hwpx java jpeg jpg js json jsx key kt log md numbers odp ods odt pages pdf png ppt pptx py rs rtf sql swift tif tiff toml ts tsv tsx txt webp xls xlsm xlsx xml yaml yml".split(separator: " ").map(String.init))
  /// Goes up as a picture, also of a kind the Mac would have to turn into another.
  static func isPicture(_ name: String) -> Bool { isImage(name) || ["heif", "tif", "tiff", "bmp"].contains((name as NSString).pathExtension.lowercased()) }
  static func sends(_ name: String) -> Bool { taken.contains((name as NSString).pathExtension.lowercased()) }

  static func isImage(_ name: String) -> Bool { ["png", "jpg", "jpeg", "webp", "gif", "heic"].contains((name as NSString).pathExtension.lowercased()) }
}
