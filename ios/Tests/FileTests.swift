import Foundation
import Testing
@testable import BridgePhone

struct FileTests {
  private func file(_ name: String, _ data: Data) throws -> URL {
    let url = URL.temporaryDirectory.appending(path: UUID().uuidString).appending(path: name)
    try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try data.write(to: url)
    return url
  }

  @Test func readsWhatTheMacTakes() throws {
    let photo = try Composer.read(file("보고서.pdf", Data("%PDF".utf8))).get()
    #expect(photo.name == "보고서.pdf")
    #expect(photo.data == Data("%PDF".utf8))
  }

  @Test func saysWhyNot() throws {
    #expect(throws: Composer.Unfit.self) { try Composer.read(file("a.sh", Data([1]))).get() }
    #expect(throws: Composer.Unfit.self) { try Composer.read(file("a.pdf", Data(count: Composer.most + 1))).get() }
    #expect(throws: Composer.Unfit.self) { try Composer.read(file("a.txt", Data())).get() }
    #expect(throws: Composer.Unfit.self) { try Composer.read(URL(filePath: "/nowhere/a.pdf")).get() }
  }

  @MainActor @Test func aPictureAmongTheFilesGoesAsAPicture() throws {
    #expect(try Composer.read(file("a.jpg", Composer.sample(0))).get().name == nil)
    #expect(try Composer.read(file("a.TIFF", Composer.sample(0))).get().name == nil)
    // Its ending says so, but it is none: then it goes up as it is.
    #expect(try Composer.read(file("b.png", Data([1, 2]))).get().name == "b.png")
  }
}
