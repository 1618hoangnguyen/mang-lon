# Codex Auto Login: kế hoạch

Ứng dụng desktop (Electron) thay cho extension `zixfel.codex-account-swapper-0.3.0` và kế thừa các tính năng cốt lõi từ `GPT-Tool` (shoptaikhoan). Chức năng: đăng nhập OAuth tự động hàng loạt tài khoản ChatGPT/Codex, quản lý và đổi/xoay vòng 2FA (TOTP) hàng loạt, chuyển đổi đa chiều định dạng session giữa các tool, làm mới token, và export/push session sang Codex CLI / CLIProxyAPI / Cockpit Tools / 9router / AxonHub / Codex Manager / Sub2API.

## 1. Stack

| Thành phần | Lựa chọn | Lý do |
|---|---|---|
| Khung app | Electron + electron-vite + TypeScript | Hot reload, build main/preload/renderer tách riêng |
| UI | React + Tailwind + shadcn/ui, TanStack Table | Bảng tài khoản lớn, lọc/chọn nhiều |
| Tự động hoá trình duyệt | `playwright-core`, `channel: "chrome"`, dự phòng `msedge` | Trình duyệt thực tế để đổi 2FA (Settings ChatGPT Web) và làm fallback giải Captcha/Cloudflare |
| Fast HTTP Client (tuỳ chọn) | TLS-impersonate / HTTP client (giả lập Chrome TLS + Header) | Kế thừa từ `GPT-Tool`: đăng nhập siêu tốc không cần mở trình duyệt, tốn cực ít RAM |
| TOTP | `otplib` | Sinh mã OTP đăng nhập và xác thực kích hoạt/đổi secret 2FA mới |
| Lưu trữ | File JSON mã hoá bằng `safeStorage` của Electron (DPAPI trên Windows) | Không có native module; đủ dùng cho vài nghìn tài khoản |
| IPC | `contextBridge` + kênh có kiểu (zod để validate) | Renderer không có quyền Node |
| Đóng gói | electron-builder (NSIS cho Windows, portable) | |

Bỏ hẳn Python, venv, cài bằng winget và server trung gian ở cổng 9876.

## 2. Cấu trúc

```
src/
  main/
    index.ts              # tạo cửa sổ, đăng ký IPC
    ipc.ts                # handler: accounts.*, login.*, twoFactor.*, converter.*, export.*, settings.*
    oauth/
      pkce.ts             # verifier/challenge/state
      client.ts           # buildAuthUrl, exchangeCode, refreshToken, decodeJwt
      callbackServer.ts   # 127.0.0.1:1455, định tuyến theo state -> Promise
    automation/
      browserPool.ts      # mở trình duyệt, context riêng cho mỗi tài khoản, kill khi xong
      loginFlow.ts        # state machine đăng nhập OAuth: detect -> act -> loop
      twoFactorFlow.ts    # state machine đổi / bật / tắt 2FA trên ChatGPT Web
      selectors.ts        # selector cho email/pwd/otp/consent/mfa settings/lỗi (dễ cập nhật)
      detectors.ts        # xác định bước hiện tại: EMAIL|PASSWORD|OTP|CONSENT|CALLBACK|MFA_*|ERROR|UNKNOWN
    converter/
      formatConverter.ts  # chuyển đổi qua lại giữa 7 định dạng session/token
      syntheticToken.ts   # sinh JWT id_token giả lập khi session thô thiếu id_token
    integrations/
      nineRouter.ts       # push trực tiếp sang 9router qua HTTP API (cổng 9876)
      cockpit.ts          # push trực tiếp sang Cockpit Tools local API
    queue/
      jobQueue.ts         # concurrency, retry, pause/resume/cancel, sự kiện tiến độ
    store/
      vault.ts            # đọc/ghi mã hoá, ghi atomic (file tạm + đổi tên)
      models.ts           # Account, Credential, TokenSet, JobResult, TwoFactorJob
    parsers/
      inputParser.ts      # email|pass|2fa, tab, khối "Tài khoản:/Mật khẩu:/2FA:", CSV
    exporters/            # mỗi file: (accounts, opts) => {files: [{name, content}]}
      codexAuthJson.ts
      cliproxyapi.ts
      cockpit.ts
      nineRouter.ts
      axonHub.ts          # định dạng AxonHub (kế thừa từ GPT-Tool)
      codexManager.ts     # định dạng Codex Manager
      sub2api.ts          # định dạng Sub2API account
      csv.ts
      twoFactorResult.ts  # xuất danh sách sau khi đổi 2FA (email|pass|new_2fa|recovery_codes)
    importers/            # cũng có detect(): nhận biết định dạng file đầu vào
      codexAuthJson.ts, cliproxyapi.ts, cockpit.ts, nineRouter.ts, chatgptSession.ts, axonHub.ts, sub2api.ts
    utils/
      redaction.ts        # che token (eyJ... / Bearer...) trong log và file failed.txt
    codexSwitch.ts        # ghi ~/.codex/auth.json (sao lưu file cũ trước)
  preload/index.ts
  renderer/
    pages/ Accounts, AutoLogin, TwoFactor, Converter, Export, Import, Settings, Logs
```

## 3. Mô hình dữ liệu

```ts
Account {
  id: string                 // = chatgpt_account_id nếu có, nếu không thì uuid
  email: string
  credential?: {
    password: string
    totpSecret?: string
    recoveryCodes?: string[] // Danh sách mã khôi phục dự phòng sau khi đổi/bật 2FA
  }
  tokens?: { accessToken; refreshToken; idToken; expiresAt; lastRefresh }
  chatgptAccountId?: string
  planType?: string          // free/plus/pro/team...
  twoFactorStatus?: 'enabled' | 'disabled' | 'unknown'
  last2FaRotatedAt?: string  // Thời điểm đổi 2FA gần nhất
  status: 'new'|'ok'|'expired'|'failed'|'needs_manual'|'locked'
  lastError?: string
  tags: string[]
  createdAt; updatedAt
}

TwoFactorJob {
  id: string
  email: string
  password: string
  currentTotpSecret?: string
  action: 'rotate' | 'enable' | 'disable' // rotate: đổi secret mới; enable: bật 2FA; disable: tắt 2FA
  newTotpSecret?: string                  // Secret Base32 mới do OpenAI sinh ra
  recoveryCodes?: string[]                // Mã backup nhận được từ OpenAI
  status: 'pending' | 'running' | 'ok' | 'failed' | 'needs_manual'
  step?: string                           // Báo cáo bước chi tiết (logging_in, disabling_old, getting_secret, verifying_new, done)
  error?: string
}
```

Có tuỳ chọn "Không lưu mật khẩu/2FA sau khi đăng nhập thành công", bật mặc định. Khi dùng chức năng đổi 2FA, người dùng có tuỳ chọn "Tự động cập nhật 2FA mới vào Vault".

## 4. Luồng đăng nhập tự động (OAuth PKCE)

1. Người dùng dán danh sách vào ô nhập hoặc chọn file. Parser hiển thị trước: số dòng hợp lệ, số dòng lỗi, email trùng.
2. `jobQueue` chạy với `concurrency` từ 1 đến N (mặc định 2).
3. Với mỗi job:
   - Tạo PKCE và `state`, đăng ký `state` với `callbackServer`. Chỉ có một server ở cổng 1455, nó chuyển callback tới đúng job theo `state`, nhờ vậy chạy song song được mà không cần đổi `redirect_uri`.
   - Mở một `browserContext` mới rồi `goto(authUrl)` (hỗ trợ cấu hình Proxy per-job hoặc global).
   - Lặp state machine (tối đa ~60s):
     - `EMAIL`: điền, submit
     - `PASSWORD`: điền, submit
     - `OTP`: tạo mã TOTP (nếu mã còn dưới 3s thì chờ sang mã mới), điền, submit
     - `CONSENT`: bấm Continue/Authorize
     - `CALLBACK`: Promise của server đã resolve, thoát vòng lặp
     - `ERROR`: phân loại lỗi thông minh (kế thừa từ `GPT-Tool`):
       * `mfa_required`: thiếu 2FA secret trong danh sách
       * `account_locked` / `account_disabled` / `banned`: tài khoản bị khoá
       * `password_incorrect`: sai mật khẩu
       * `add_phone_required`: OpenAI bắt thêm số điện thoại (`/add-phone`)
       * `invalid_state` / HTTP 409: lỗi session OAuth, tự động retry tối đa 3 lần
     - `UNKNOWN` quá X giây: nếu đang chạy headed thì chuyển sang `needs_manual` để người dùng tự làm tiếp trong cửa sổ đó; nếu headless thì báo lỗi
   - `exchangeCode`, rồi `decodeJwt` để lấy email/plan/account_id, rồi `vault.upsert`. Nếu trùng email hoặc account_id thì ghi đè.
   - Đóng context. Nếu job lỗi cần retry thì khởi động lại cả trình duyệt, tối đa 3 lần.
4. **Tích hợp đẩy trực tiếp (Direct Push)**:
   - Tuỳ chọn "Tự động đẩy vào 9router" (`POST http://localhost:9876/api/import`).
   - Tuỳ chọn "Tự động đẩy vào Cockpit Tools".
5. Gửi sự kiện tiến độ qua IPC `login:progress` (jobId, step, status, message).
6. Tự động ghi file `failed.txt` cho các tài khoản thất bại (được che token bằng `redaction.ts`) để người dùng dễ lọc lại danh sách lỗi.

## 5. Luồng đổi / xoay vòng 2FA hàng loạt (Batch 2FA Manager)

Chức năng phục vụ nhu cầu thay đổi mã 2FA hàng loạt (khi mua tài khoản về cần bảo mật lại, đổi secret định kỳ, hoặc tắt/bật 2FA).

### 5.1. Các chế độ hành động (Action Mode)
- **`Rotate` (Đổi 2FA mới - Mặc định)**: Dành cho tài khoản đang có 2FA. Tắt 2FA bằng secret cũ -> Bật 2FA mới -> Lấy secret mới do OpenAI cấp -> Xác thực kích hoạt -> Thu thập recovery codes.
- **`Enable` (Bật 2FA)**: Dành cho tài khoản chưa có 2FA. Bật 2FA mới -> Lấy secret -> Xác thực kích hoạt -> Thu thập recovery codes.
- **`Disable` (Tắt 2FA)**: Tắt 2FA bằng secret hiện tại (hoặc mật khẩu) -> Tài khoản trở về trạng thái không 2FA.

### 5.2. Quy trình State Machine trên Playwright (`twoFactorFlow.ts`)
1. **Khởi tạo & Đăng nhập web session**:
   - Mở browser context độc lập, điều hướng đến `https://chatgpt.com/auth/login`.
   - Nhập `email` -> `password` -> nhập OTP từ `currentTotpSecret` (tính qua `otplib`).
   - Chờ chuyển hướng thành công vào giao diện chính `chatgpt.com`.
2. **Mở Cài đặt bảo mật**:
   - Click Profile menu (nút tài khoản ở góc giao diện) -> Click `Settings`.
   - Chọn tab `Security` (Bảo mật).
   - Kiểm tra trạng thái hiện tại của mục `Multi-factor authentication (MFA)`.
3. **Thực hiện hành động theo chế độ**:
   - **Nhánh Tắt 2FA cũ (khi chọn Rotate hoặc Disable)**:
     - Click nút `Disable` / `Turn off`.
     - Nếu có dialog xác thực: tự động sinh OTP từ `currentTotpSecret` hoặc điền mật khẩu theo yêu cầu của giao diện.
     - Chờ hoàn tất xác nhận tắt 2FA.
   - **Nhánh Bật 2FA mới (khi chọn Rotate hoặc Enable)**:
     - Click nút `Enable` / `Turn on` -> Chọn phương thức `Authenticator app`.
     - Modal hiện mã QR -> Click `Can't scan QR code?` (hoặc `Enter manual key`) để hiện chuỗi Base32 dạng text.
     - Dùng locator đọc chuỗi `newTotpSecret` trực tiếp từ giao diện.
     - Dùng `otplib` sinh mã OTP 6 số từ `newTotpSecret` (nếu thời gian còn < 3s thì chờ chu kỳ tiếp theo).
     - Điền mã OTP vào ô xác thực kích hoạt và bấm submit/confirm.
     - Khi modal hiển thị danh sách `Recovery Codes` dự phòng: đọc và lưu toàn bộ mã này.
     - Bấm `Done` / Hoàn tất.
4. **Cập nhật dữ liệu & Xuất kết quả**:
   - Cập nhật thông tin tài khoản trong `vault` (thay thế secret cũ bằng `newTotpSecret`, lưu `recoveryCodes`, cập nhật `last2FaRotatedAt`).
   - Bắn sự kiện IPC `twoFactor:progress` cập nhật bảng UI theo thời gian thực.
   - Cho phép xuất kết quả ngay sau khi chạy:
     + Định dạng chuẩn: `email|password|new_2fa_secret`
     + Định dạng chi tiết: `email|password|new_2fa_secret|recovery_codes`
     + File CSV / JSON chi tiết kèm trạng thái và thời gian.

## 6. Quản lý token

- Làm mới thủ công (một hoặc nhiều tài khoản) và tự động: bộ hẹn giờ quét các token sắp hết hạn trong 24h (có thể cấu hình).
- Nếu refresh bị lỗi `invalid_grant` thì chuyển sang `expired`. Nếu còn lưu mật khẩu thì có nút "Đăng nhập lại".
- "Dùng cho Codex": ghi `~/.codex/auth.json`, file cũ được sao lưu thành `auth.json.bak-<timestamp>`.
- Ghi chú về 2FA: Sau khi đổi 2FA thành công, các access_token/refresh_token OAuth hiện có vẫn dùng bình thường cho đến khi hết hạn; khi cần đăng nhập lại từ đầu hoặc cấp quyền mới thì app sẽ dùng `totpSecret` mới đã lưu.

## 7. Export / Import & Chuyển đổi định dạng đa chiều

Ứng dụng hỗ trợ chuyển đổi qua lại giữa **7 định dạng công cụ AI/Codex phổ biến nhất hiện nay**:

| Định dạng | Mô tả / Cấu trúc | Ghi chú |
|---|---|---|
| Codex CLI `auth.json` | `{OPENAI_API_KEY:null, tokens:{id_token,access_token,refresh_token,account_id}, last_refresh}` | Mỗi tài khoản một file `<email>.auth.json` |
| CLIProxyAPI (CPA) | `{type:"codex", email, access_token, refresh_token, id_token, account_id, expired, last_refresh}` | Thả thẳng vào `auth-dir` của CLIProxyAPI |
| Cockpit Tools | Mảng token hoặc export bundle JSON Lines của Cockpit | Hỗ trợ push API trực tiếp |
| 9router | `{connections:[{accessToken, refreshToken, idToken, expiresAt, ...}]}` | Tương thích hoàn toàn với 9router |
| AxonHub | Định dạng token cho hệ sinh thái AxonHub | Kế thừa từ `GPT-Tool` (tự chèn placeholder refresh_token nếu dùng session thô) |
| Codex Manager | Định dạng file JSON quản lý tài khoản của Codex Manager | Kế thừa từ `GPT-Tool` |
| Sub2API | Định dạng payload account của Sub2API | Kế thừa từ `GPT-Tool` |
| CSV / Text | email, plan, status, expiresAt, totpSecret | Xuất bảng tổng hợp |
| Danh sách 2FA | `email|password|new_2fa_secret` hoặc kèm recovery codes | Xuất sau khi đổi 2FA |

### 7.1. Bộ chuyển đổi session thông minh (Format Converter)
- **Cơ chế Synthetic ID Token (`syntheticToken.ts`)**:
  Khi import session JSON thô từ trình duyệt (chỉ có `access_token` hoặc `session_token`), ứng dụng tự động giải mã JWT payload (`chatgpt_account_id`, `chatgpt_plan_type`, `user_id`) để dựng một synthetic JWT `id_token` hợp lệ, giúp session thô có thể xuất sang CPA, Cockpit, 9router hay AxonHub mà không bị lỗi thiếu trường bắt buộc.
- **Trình bóc tách đệ quy**: Nhận diện mọi cấu trúc JSON lồng nhau (mảng tài khoản, object bao bọc, session dump) để trích xuất token tự động.

## 8. GUI

- **Accounts**: bảng (email, plan, trạng thái, hạn dùng, trạng thái 2FA, tag), tìm kiếm/lọc, chọn nhiều. Thao tác: Làm mới, Dùng cho Codex, Đổi 2FA (mở tác vụ đổi 2FA cho các dòng được chọn), Export, Xoá, Đăng nhập lại.
- **Auto Login**: ô nhập/chọn file, bảng xem trước, tuỳ chọn (headed/headless, concurrency, retry, proxy, debug, push sang 9router/Cockpit, có lưu thông tin đăng nhập không), bảng job cập nhật trực tiếp (bước hiện tại, thời gian, lỗi), các nút Pause/Resume/Cancel/Retry failed, nút tải file `failed.txt`.
- **TwoFactor (Đổi 2FA hàng loạt)**:
  - Khung nhập danh sách (`email|pass|old_2fa` hoặc nạp từ file txt/csv hoặc chọn từ kho Accounts).
  - Lựa chọn chế độ: Rotate (Đổi secret mới), Enable (Bật 2FA), Disable (Tắt 2FA).
  - Cấu hình: Headless/Headed, concurrency (1..N), tự động lưu vào Vault.
  - Bảng tiến độ realtime: Email, Chế độ, Trạng thái (Running/Success/Failed/Needs manual), Bước chi tiết, Secret mới, Recovery Codes, Thao tác mở trình duyệt can thiệp tay khi cần.
  - Bộ nút xuất nhanh: Copy kết quả `email|pass|new_2fa` vào Clipboard, Tải file TXT, Tải file CSV chi tiết.
- **Converter (Chuyển đổi session/token)**:
  - Khung dán JSON hoặc kéo thả file từ bất kỳ tool nào (Session web, 9router, Cockpit, CPA...).
  - Chọn định dạng đích muốn xuất (trong 7 định dạng trên).
  - Tự động phát hiện email, tài khoản, tự sinh synthetic `id_token` nếu thiếu, xem trước kết quả và tải về.
- **Import / Export**: Quản lý xuất/nhập kho tài khoản với các bộ lọc thông minh.
- **Logs**: log có cấu trúc, lọc theo job đăng nhập hoặc job đổi 2FA.
- **Settings**: chọn trình duyệt (Chrome/Edge/đường dẫn tuỳ chỉnh), proxy mặc định, cổng 9router, thư mục export mặc định, lịch tự làm mới token, giao diện sáng/tối, ngôn ngữ vi/en.
- Khay hệ thống (tray): hiện tài khoản Codex đang dùng, cho đổi nhanh.

## 9. Bảo mật

- Toàn bộ vault mã hoá bằng `safeStorage`. Mật khẩu, secret 2FA và recovery codes không bao giờ ghi ra file tạm hay log không mã hoá. Token trong log bị che (`eyJ…abcd` / `Bearer [redacted]`) bằng `redaction.ts`.
- `contextIsolation: true`, `nodeIntegration: false`, CSP chặt, validate IPC bằng zod.
- Callback server chỉ bind vào `127.0.0.1`, từ chối `state` lạ, có timeout, và tắt khi không còn job nào.
- Trên giao diện: 2FA secret mới có chế độ ẩn/hiện hoặc nút copy trực tiếp để tránh nhìn trộm màn hình.
- Hiện cảnh báo khi export có chứa refresh_token hoặc mật khẩu/2FA secret.

## 10. Lộ trình

| Giai đoạn | Nội dung | Kết quả |
|---|---|---|
| 0 | Dựng khung electron-vite + React + Tailwind, IPC có kiểu, vault, cơ chế redaction | App chạy được, lưu/đọc tài khoản an toàn |
| 1 | `oauth/*`, callbackServer, đăng nhập thủ công (mở trình duyệt hệ thống), trang Accounts, Dùng cho Codex | Tương đương phần đăng nhập thủ công của extension cũ |
| 2 | `automation/*` + `jobQueue` + trang Auto Login (concurrency, proxy, direct push sang 9router/Cockpit, phân loại lỗi) | Đăng nhập hàng loạt ổn định |
| 3 | `twoFactorFlow.ts` + trang TwoFactor (Đổi 2FA hàng loạt: Rotate, Enable, Disable, lưu recovery codes, xuất danh sách mới) | Đổi và quản lý 2FA tự động hàng loạt |
| 4 | Bộ Converter (`formatConverter.ts`, `syntheticToken.ts`) + 7 Exporters (Codex, CPA, Cockpit, 9router, AxonHub, CodexManager, Sub2API) | Chuyển đổi và xuất session toàn diện |
| 5 | Làm mới token (thủ công + tự động), concurrency N, pause/resume, retry failed, xuất `failed.txt` | Tối ưu hiệu năng và độ tin cậy |
| 6 | Tray, Settings, i18n, đóng gói electron-builder, tự cập nhật (tuỳ chọn) | File cài đặt `.exe` |

Kiểm thử: unit test (vitest) cho pkce, decodeJwt, inputParser, formatConverter (chuyển đổi chéo giữa 7 format), syntheticToken, mọi exporter/importer, detectors (dùng HTML snapshot), logic sinh và xác thực mã TOTP của otplib. Test E2E đăng nhập và đổi 2FA chạy tay với 1–2 tài khoản thật.

## 11. Việc cần xác minh trước khi code

- [ ] Schema import/export Codex của Cockpit Tools (đọc source).
- [ ] Các trường bắt buộc của CLIProxyAPI khi tự refresh token: có cần `id_token`/`account_id` không.
- [ ] Hạn thực tế của access token và refresh token rotation của `auth.openai.com`: refresh token cũ có bị vô hiệu sau khi refresh không.
- [ ] Selector DOM mới nhất của modal MFA trên `chatgpt.com`:
  - Nút chuyển từ quét QR sang hiển thị mã nhập tay (manual key text) để bóc tách secret Base32.
  - Bước xác thực khi Disable 2FA: OpenAI yêu cầu nhập mật khẩu, OTP cũ hay cả hai.
  - Vị trí và định dạng hiển thị các mã khôi phục dự phòng (Recovery Codes).
- [ ] Kiểm tra cơ chế rate-limit hoặc kiểm tra bảo mật (Cloudflare/Arkose) khi thực hiện nhiều thao tác đổi 2FA liên tiếp trên cùng IP để khuyến nghị proxy hoặc concurrency phù hợp.
