import SwiftUI

struct AddressView: View {
  @Environment(BridgeStore.self) private var store
  @State private var typed = ""
  @State private var wrong = false
  @FocusState private var focused: Bool

  var body: some View {
    NavigationStack {
      Form {
        Section {
          TextField("맥이름.tailnet.ts.net", text: $typed)
            .textContentType(.URL).keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
            .focused($focused).submitLabel(.continue).onSubmit(go)
            .accessibilityIdentifier("address")
        } header: { Text("맥의 주소") } footer: {
          Text(wrong ? "ts.net으로 끝나는 주소를 넣어 주세요." : "맥의 Bridge에서 설정, 기기에 나오는 주소입니다. 이 iPhone에도 Tailscale이 켜져 있어야 합니다.")
            .foregroundStyle(wrong ? Theme.danger : Theme.text3)
        }
        Section { Button("연결", action: go).disabled(typed.isEmpty) }
      }
      .scrollContentBackground(.hidden).background(Theme.paper)
      .navigationTitle("Bridge")
      .toolbar { if store.client != nil { ToolbarItem(placement: .topBarLeading) { Button("취소") { store.keepAddress() } } } }
      .onAppear {
        if typed.isEmpty, let now = store.client?.address { typed = now.url.absoluteString.replacing("https://", with: "") }
        focused = true
      }
    }
  }

  private func go() {
    guard let address = BridgeAddress(typed) else { wrong = true; return }
    if address == store.client?.address { store.keepAddress() } else { store.use(address) }
  }
}

/// The number to compare with the one on the Mac. Asked for only by a tap: the Mac gives a few an hour.
struct RegisterView: View {
  @Environment(BridgeStore.self) private var store
  @State private var code = ""
  @State private var message = ""
  @State private var asking = false

  var body: some View {
    NavigationStack {
      VStack(alignment: .leading, spacing: 16) {
        if code.isEmpty {
          Text("맥에서 한 번 허용하면 이 iPhone으로 세션을 보고 답할 수 있습니다.")
        } else {
          Text("맥의 Bridge 창에 같은 번호가 나오면 허용을 눌러 주세요.")
          Text(code.prefix(3) + " " + code.suffix(3))
            .font(.system(.largeTitle, design: .monospaced).weight(.semibold))
            .accessibilityLabel(code.map(String.init).joined(separator: " "))
            .accessibilityIdentifier("code")
        }
        if !message.isEmpty { Text(message).foregroundStyle(Theme.danger) }
        if code.isEmpty { Button("번호 받기") { asking = true }.buttonStyle(BlockButton(filled: true)).disabled(asking) }
        Spacer()
      }
      .foregroundStyle(Theme.ink)
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(Theme.side)
      .background(Theme.paper)
      .navigationTitle(store.client?.address.shortName ?? "")
      .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("주소 바꾸기") { store.changeAddress() } } }
      .task(id: asking) { if asking { await register(); asking = false } }
    }
  }

  private func register() async {
    guard let client = store.client else { return }
    message = ""
    do {
      switch try await client.askToRegister() {
      case .registered: return store.registered()
      case .later(let s): message = "번호를 너무 자주 받았습니다. \(max(1, Int(s / 60)))분 뒤에 다시 받을 수 있습니다."; return
      case .waiting(let number, _): code = number
      default: return
      }
      while !Task.isCancelled {
        try await Task.sleep(for: .seconds(2))
        // A dropped connection is no answer: the number stays good for five minutes.
        guard let state = try? await client.registration() else { continue }
        switch state {
        case .registered: return store.registered()
        case .refused: code = ""; message = "맥에서 거절했습니다. 10분 뒤에 다시 받을 수 있습니다."; return
        case .none: code = ""; message = "번호가 만료되었습니다."; return
        default: break
        }
      }
    } catch is CancellationError {
    } catch { message = (error as? BridgeError)?.text ?? BridgeError.unreachable.text }
  }
}
