import Testing
@testable import BridgePhone

/// The cases of src/utils/fuzzyGo.ts.
struct FinderTests {
  @Test(arguments: [("", "아무거나"), ("환불", "환불 규칙 문서"), ("환불규칙", "환불 규칙 문서"), ("문서 환불", "환불 규칙 문서"), ("ㅎㅂㄱㅊ", "환불 규칙 문서"), ("ㅎㅂ ㄱㅊ", "환불 규칙 문서"), ("SHOP", "shop-gui"), ("sg", "shop gui"), ("환문", "환불 규칙 문서")])
  func finds(_ words: String, _ text: String) { #expect(Finder.matches(words, text)) }

  @Test(arguments: [("문환", "환불 규칙 문서"), ("ㄱㅊㅎ", "환불 규칙 문서"), ("x", "환불 규칙 문서")])
  func doesNotFind(_ words: String, _ text: String) { #expect(!Finder.matches(words, text)) }
}
