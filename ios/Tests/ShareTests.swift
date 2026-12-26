import Foundation
import Security
import Testing
import UIKit
@testable import BridgePhone

struct ShareTests {
  private let folder: URL
  init() throws {
    folder = FileManager.default.temporaryDirectory.appending(path: "share-test-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
  }
  private func file(_ name: String, _ bytes: Data) throws -> URL { let url = folder.appending(path: name); try bytes.write(to: url); return url }

  /// Written in pieces it is the same as at once, also over the seam between two of them.
  @Test func theBodyIsWholeAndNeverInMemoryAtOnce() throws {
    let bytes = Data((0..<(3 * 256 * 1024 + 1001)).map { UInt8(truncatingIfNeeded: $0 &* 31) })
    let body = try ShareClient.body(of: try file("a", bytes), name: "회의 \"록\".pdf")
    let read = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: body)) as? [String: String])
    #expect(read["name"] == "회의 \"록\".pdf")
    #expect(read["dataBase64"].flatMap { Data(base64Encoded: $0) } == bytes)
  }

  @Test func whatIsTakenAndWhatIsNot() throws {
    func kept(_ name: String, _ bytes: Data, called: String? = nil) throws -> Result<SharedThing, ShareClient.Failure> { ShareItems.keep(try file(name, bytes), called, nil, folder) }
    #expect(try kept("x.pdf", Data([1, 2]), called: "보고서").get().name == "보고서.pdf")
    #expect(try kept("y.pdf", Data([1, 2]), called: "보고서.pdf").get().name == "보고서.pdf")
    #expect(throws: ShareClient.Failure(text: "z.exe: 맥이 받지 않는 형식입니다.")) { try kept("z.exe", Data([1])).get() }
    #expect(throws: ShareClient.Failure(text: "e.txt: 비어 있습니다.")) { try kept("e.txt", Data()).get() }
    #expect(throws: ShareClient.Failure.self) { try kept("big.zip.txt", Data(count: ShareItems.bytes + 1)).get() }
    let wide = UIGraphicsImageRenderer(size: CGSize(width: 1500, height: 500)).image { UIColor.red.setFill(); $0.fill(CGRect(x: 0, y: 0, width: 1500, height: 500)) }
    let picture = try kept("p.png", #require(wide.pngData()), called: "바다").get()
    #expect(picture.name == "바다.jpg")
    let size = try #require(UIImage(contentsOfFile: picture.file.path)?.size)
    #expect(max(size.width, size.height) <= 2048)
    #expect(max(picture.small?.size.width ?? 0, picture.small?.size.height ?? 0) <= 240)
  }

  @Test func sessionsOfTheList() throws {
    let json = #"{"thread":{"id":"a","title":"검토","updated_at":"2026-12-24"},"project":{"name":"쇼핑몰"},"pendingPermissions":[{"id":"p","command":"ls"}]}"#
    let one = try JSONDecoder().decode(ShareClient.Session.self, from: Data(json.utf8))
    #expect(one.title == "검토" && one.folder == "쇼핑몰" && one.waits)
  }

  /// A phone that was let in before there was a share sheet stays let in, and the secret lies in one place only.
  @Test func theKeyMovesOnce() throws {
    let own = try #require(Bundle.main.object(forInfoDictionaryKey: "OwnKeyGroup") as? String), shared = try #require(Bundle.main.object(forInfoDictionaryKey: "KeyGroup") as? String)
    let host = "https://test-\(UUID().uuidString).example.ts.net", key = DeviceKey(name: "bridge_device_x", secret: "s")
    func there(_ group: String) -> Bool { SecItemCopyMatching([kSecClass: kSecClassGenericPassword, kSecAttrService: "com.twkk0.bridge.phone.device", kSecAttrAccount: host, kSecAttrAccessGroup: group] as CFDictionary, nil) == errSecSuccess }
    let added = SecItemAdd([kSecClass: kSecClassGenericPassword, kSecAttrService: "com.twkk0.bridge.phone.device", kSecAttrAccount: host, kSecAttrAccessGroup: own, kSecValueData: try JSONEncoder().encode(key), kSecAttrAccessible: kSecAttrAccessibleWhenUnlockedThisDeviceOnly] as CFDictionary, nil)
    #expect(added == errSecSuccess)
    #expect(KeyStore.load(host: host) == key)
    #expect(there(shared) && !there(own))
    #expect(KeyStore.load(host: host) == key)
    KeyStore.remove(host: host)
    #expect(!there(shared) && KeyStore.load(host: host) == nil)
  }
}
