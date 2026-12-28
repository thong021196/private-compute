# Triển khai Private Compute

[English](README.md)

Thư mục này chứa mọi thứ cần để chạy Private Compute trên máy chủ của bạn và kết nối các máy chủ ảo hoá vào hệ thống.

| Tệp                      | Công dụng                                                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `setup.sh`              | Cài toàn bộ hệ lên một VPS Ubuntu 24.04 mới, kèm HTTPS và sao lưu                                          |
| `backup.sh`             | Sao lưu có mã hoá và khôi phục                                                                              |
| `docker-compose.yml`     | Bộ chạy trên một máy: PostgreSQL 16, migration, gateway, web, guacd                                   |
| `Dockerfile.gateway`     | Image gateway (nhiều giai đoạn, không chạy bằng root; đồng thời chạy migration và phục vụ bộ cài host agent) |
| `Dockerfile.web`         | Image ứng dụng web (giao diện Next.js + REST API, nhiều giai đoạn, không chạy bằng root)                     |
| `install-host-agent.sh`  | Cài `pc-host` trên máy chủ Ubuntu hoặc Proxmox VE thành dịch vụ systemd đã gia cố bảo mật                    |
| `install-host-agent.ps1` | Cài `pc-host` trên Windows Server có Hyper-V thành dịch vụ Windows                                           |

## 1. Đưa lên internet

Cần chuẩn bị:

- một VPS **Ubuntu 24.04** mới, từ 4 GB bộ nhớ (nên 8 GB), không chạy website khác;
- một tên miền, ví dụ `may.example.com`, có bản ghi DNS loại A trỏ về IP của VPS;
- một tài khoản gửi email (SMTP), để gửi mã đăng nhập và lời mời;
- cổng 80 và 443 mở. Không cần mở cổng nào khác.

Đăng nhập VPS bằng SSH rồi chạy:

```sh
apt-get update && apt-get install -y git
git clone https://github.com/thong021196/private-compute /opt/private-compute/app
sudo bash /opt/private-compute/app/deploy/setup.sh
```

Lệnh hỏi tên miền, email của bạn và địa chỉ SMTP, rồi tự cài mọi thứ, xin chứng chỉ HTTPS, khởi động và sao lưu lần đầu.
Mất khoảng 5 đến 15 phút. Xong thì mở `https://may.example.com` và đăng ký công ty đầu tiên.

| Việc | Cách làm |
| --- | --- |
| Nâng cấp | `git -C /opt/private-compute/app pull` rồi chạy lại `setup.sh` |
| Đổi cấu hình | sửa `/etc/private-compute/env` rồi chạy lại `setup.sh` |
| Chỉ cho một số người mở công ty | `SIGNUP_ALLOWED=ban@example.com,@congty.vn` trong tệp trên. Để trống: ai cũng đăng ký được. Người được mời luôn vào được |
| Xem lỗi | `journalctl -u private-compute-web -u private-compute-gateway -n 100` |
| Mở trang vận hành `/ops` cho bạn | `sudo -u postgres psql pc -c "update users set is_operator = true where email = 'ban@example.com'"` |

### Sao lưu

Mỗi đêm lúc 2 giờ 30 (giờ của VPS), cơ sở dữ liệu và cấu hình được mã hoá rồi lưu lại. Bản trên VPS giữ 7 ngày. Lỗi thì có
email báo.

**Khoá khôi phục** nằm ở `/root/private-compute-recovery-key.txt`. Chép sang nơi an toàn ngoài VPS rồi xoá trên VPS. Mất
khoá này thì không mở được bản sao lưu nào.

**Gửi thêm một bản ra ngoài VPS** (nên làm, giữ 30 ngày): tạo một kho S3, ví dụ Backblaze B2, thêm vào
`/etc/private-compute/env`:

```sh
BACKUP_REMOTE=offsite:ten-kho/private-compute
RCLONE_CONFIG_OFFSITE_TYPE=s3
RCLONE_CONFIG_OFFSITE_PROVIDER=Other
RCLONE_CONFIG_OFFSITE_ENDPOINT=https://s3.us-west-004.backblazeb2.com
RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID=...
RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY=...
```

Thử ngay: `systemctl start private-compute-backup && journalctl -u private-compute-backup -n 5`.

**File trên máy Ubuntu mà mọi người tự thêm** không nằm trong bản sao lưu trên. Muốn sao lưu cả chúng, khai báo nơi lưu trong
cùng tệp đó rồi chạy lại `setup.sh`:

```sh
PC_BACKUP_REMOTE=offsite:ten-bucket/computers
PC_BACKUP_QUOTA_GB=50
```

Phần này dùng chung các dòng `RCLONE_CONFIG_…`. Mỗi ngày một lần, khi máy bật, máy tải lên phần vừa thay đổi, đã mã hoá bằng mật
khẩu riêng. Máy chỉ thêm được bản sao, không xoá được. Máy chủ dọn bản cũ hằng tuần, giữ 7 ngày, 5 tuần và 6 tháng. Khôi phục
file ngay trong ứng dụng, vào chính máy đó hoặc máy thay thế. Mật khẩu nằm trong cơ sở dữ liệu nên khoá khôi phục ở trên cũng
mở được các bản này. Bản sao của máy đã xoá sẽ bị xoá sau 30 ngày.

**Khôi phục**, trên máy cũ hoặc một VPS mới đã chạy `setup.sh` với cùng tên miền:

```sh
sudo bash /opt/private-compute/app/deploy/backup.sh restore ban-sao-luu.tar.age khoa-khoi-phuc.txt
```

Phần này chỉ gồm dữ liệu của hệ (tài khoản, công ty, phân quyền, nhật ký), không gồm máy tính của nhân viên.

### Nhiều máy chủ

Có từ hai máy chủ trở lên thì một máy hỏng hay khởi động lại, mọi người vẫn làm việc bình thường. Cần, tất cả trong cùng một
mạng riêng:

- một cơ sở dữ liệu PostgreSQL 16 có máy dự phòng riêng, ví dụ dịch vụ database có sẵn của nhà cung cấp. Nó dừng là cả hệ dừng;
- một bộ cân bằng tải giữ chứng chỉ HTTPS của tên miền, có gửi `X-Forwarded-For` và chuyển được WebSocket;
- các máy chủ, cài như sau:

```sh
# máy đầu tiên hỏi thông tin một lần
sudo bash deploy/setup.sh --database-url 'postgres://user:password@10.0.0.10/pc' --node-address 10.0.0.2
# mỗi máy sau: chép /etc/private-compute/env từ máy đầu sang, rồi chạy
sudo bash deploy/setup.sh --node-address 10.0.0.3
```

Bộ cân bằng tải gửi tới cổng 80 của từng máy và kiểm tra `/api/v1/health`. Không cần giữ phiên cố định: yêu cầu tới máy nào thì
máy đó tự chuyển cho máy đang giữ kết nối. Khi một máy chủ dừng, phần mềm trên các máy tính tự nối sang máy khác sau vài giây,
màn hình đang mở tự kết nối lại. **Chỉ bộ cân bằng tải và các máy chủ được vào cổng 80 và 4000**: dùng mạng riêng và tường lửa
của nhà cung cấp. Khi nâng cấp, làm lần lượt từng máy.

## 2. Chạy bằng Docker Compose

Dành cho người đã quen Docker. Cách này không kèm HTTPS và sao lưu.

Yêu cầu: Docker Engine 24+ kèm Compose v2, tối thiểu 2 vCPU / 4 GB RAM, cổng 3000 và 4000 (hoặc reverse proxy).

```sh
cp .env.example .env                       # ở thư mục gốc của repo
openssl rand -hex 32                       # → DESKTOP_TOKEN_KEY (chạy lại lần nữa cho DATA_ENC_KEY)
openssl rand -hex 24                       # → POSTGRES_PASSWORD
$EDITOR .env                               # điền các khoá bí mật và địa chỉ công khai
docker compose -f deploy/docker-compose.yml --env-file .env up -d --build
docker compose -f deploy/docker-compose.yml ps
curl -s http://localhost:4000/health       # {"status":"ok",...}
```

Sau đó mở `APP_URL` (mặc định http://localhost:3000), tạo tài khoản và tổ chức đầu tiên, rồi kết nối máy chủ (mục 3).

Các dịch vụ được khởi động:

| Dịch vụ    | Cổng                | Ghi chú                                                                                                                                    |
| ---------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `postgres` | nội bộ              | dữ liệu nằm trong volume `pgdata`                                                                                                          |
| `migrate`  | —                   | chạy một lần `node dist/migrate.js`; `web` và `gateway` chờ bước này thành công                                                            |
| `gateway`  | 4000                | WebSocket cho host agent `/v1/agent`, MCP `/v1/mcp/:agentId`, đường hầm màn hình `/v1/desktop`, bộ cài `/install/*`, `/health`, `/metrics` |
| `web`      | 3000                | giao diện và REST API `/api/v1`                                                                                                            |
| `guacd`    | nội bộ              | proxy màn hình từ xa mà gateway sử dụng                                                                                                    |

### TLS và reverse proxy

Khi chạy thật, đặt một reverse proxy có TLS trước `web` và `gateway`, rồi đặt `APP_URL=https://app.example.com`,
`GATEWAY_URL=https://gw.example.com`, `GATEWAY_PUBLIC_WS=wss://gw.example.com` và `GATEWAY_TRUST_PROXY=1`.
Gateway cần nâng cấp WebSocket trên `/v1/agent`, `/v1/agent/relay` và `/v1/desktop`. Ví dụ với Caddy:

```caddyfile
app.example.com {
  reverse_proxy web:3000
}
gw.example.com {
  reverse_proxy gateway:4000   # Caddy tự chuyển tiếp WebSocket
}
```

Với nginx, đặt `proxy_http_version 1.1; proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade";`
và `proxy_read_timeout 120s;` cho location của gateway.

### Cấu hình gateway

Toàn bộ biến môi trường và giá trị mặc định có trong `.env.example`. Các biến quan trọng nhất:

| Biến                            | Mặc định             | Ý nghĩa                                                                                                                                                                                                        |
| ------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                  | —                    | chuỗi kết nối PostgreSQL                                                                                                                                                                                       |
| `DESKTOP_TOKEN_KEY`             | —                    | 64 ký tự hex (AES-256); web và gateway phải dùng cùng một khoá. Thiếu khoá thì đường hầm màn hình bị tắt khi chạy thật                                                                                         |
| `DATA_ENC_KEY`                  | —                    | 64 ký tự hex; mã hoá các bí mật lưu trữ (mã TOTP, client secret SSO). Bắt buộc khi chạy thật, web, gateway và migrate phải dùng cùng khoá. Đổi khoá bằng `DATA_ENC_KEY_ID` + `DATA_ENC_PREVIOUS_KEYS` |
| `GUACD_HOST` / `GUACD_PORT`     | `127.0.0.1` / `4822` | địa chỉ guacd; nhiều địa chỉ cách nhau bằng dấu phẩy sẽ chia đều màn hình                                                                                                                                                                                                  |
| `DESKTOP_RELAY_HOST` | tự nhận | địa chỉ mà guacd gọi lại gateway để lấy màn hình; chỉ đặt khi giữa hai bên có NAT |
| `PC_WINDOWS_SETUP` | trong image | đường dẫn `PrivateCompute-Setup.exe` phục vụ ở `/downloads/windows` |
| `GATEWAY_PORT`                  | `4000`               | cổng lắng nghe                                                                                                                                                                                                 |
| `GATEWAY_HEARTBEAT_SEC`         | `5`                  | chu kỳ heartbeat gửi cho host agent                                                                                                                                                                            |
| `GATEWAY_FLUSH_MS`              | `2000`               | heartbeat được ghi bằng một lệnh UPDATE gộp sau mỗi khoảng này                                                                                                                                                 |
| `GATEWAY_OFFLINE_AFTER_MS`      | `120000`             | máy chủ im lặng quá thời gian này bị đánh dấu ngoại tuyến (quét mỗi 30 giây)                                                                                                                                   |
| `GATEWAY_STALE_JOB_MS`          | `900000`             | tác vụ không báo tiến độ quá thời gian này được đưa lại vào hàng đợi                                                                                                                                           |
| `GATEWAY_MAINTENANCE_MS`        | `600000`             | dọn dẹp định kỳ: xoá máy của nhân viên đã nghỉ sau 30 ngày ân hạn và xoá phiên/mã đã hết hạn (mỗi lần chỉ một bản gateway chạy)                                                                                |
| `SMTP_URL`                      | —                    | gửi email (`smtps://user:pass@host:465` hoặc `smtp://…:587` có STARTTLS); gateway gửi hàng đợi outbox mỗi `GATEWAY_MAIL_MS` (2 giây). Để trống → email nằm lại trong hàng đợi                                 |
| `GATEWAY_ACTION_TIMEOUT_MS`     | `30000`              | thời gian chờ tối đa cho một lệnh công cụ của AI agent                                                                                                                                                         |
| `GATEWAY_TRUST_PROXY`           | `0`                  | tin tiêu đề `X-Forwarded-*` từ reverse proxy                                                                                                                                                                   |
| `GATEWAY_AUTH_FAILURES_PER_MIN` | `120`                | số lần kiểm tra token sai mỗi phút cho một IP trước khi trả 429 (không truy vấn cơ sở dữ liệu)                                                                                                                 |
| `LOG_LEVEL`                     | `info`               | log JSON ra stdout; token và khoá bí mật đều được che                                                                                                                                                          |

Với đội máy lớn, hãy nâng giới hạn số tệp mở: mỗi máy chủ kết nối dùng một descriptor (file compose đặt 65.536).

### Nâng cấp

```sh
git pull
docker compose -f deploy/docker-compose.yml --env-file .env up -d --build
```

`migrate` chạy trước (migration có khoá advisory và chạy lại an toàn). Khi gateway khởi động lại, host agent tự kết nối
lại với thời gian chờ tăng dần có ngẫu nhiên; tác vụ đang chạy vẫn tiếp tục trên máy chủ và báo kết quả sau khi kết nối lại.

## 3. Kết nối máy chủ (host agent)

Trong trang quản trị, mở **Máy chủ › Kết nối máy chủ**, chọn hệ điều hành và sao chép lệnh. Lệnh có sẵn mã đăng ký dùng
một lần (`PCR-XXXX-XXXX-XXXX`, hiệu lực 24 giờ). Gateway phục vụ cả bộ cài lẫn chương trình agent, nên máy chủ chỉ cần
truy cập được địa chỉ gateway (và nodejs.org một lần để tải Node.js).

### Máy chủ hoặc VPS chạy Ubuntu

Một máy trống cài Ubuntu 24.04 trở lên được chia thành mỗi người một máy: màn hình Ubuntu, file, tài khoản và phần CPU, RAM, ổ đĩa
riêng. Không phải chuẩn bị gì trước, nhà cung cấp VPS cũng không cần cho phép tạo máy ảo.

```sh
curl -fsSL https://gw.example.com/install/linux | sudo sh -s -- --code PCR-XXXX-XXXX-XXXX --platform incus
```

Trang **Máy chủ › Kết nối máy chủ** hiện sẵn lệnh này kèm mã. Trong khoảng 20 phút, lệnh sẽ:

1. từ chối máy không trống (có Docker, hoặc đang chạy web Private Compute), máy quá nhỏ, hoặc máy vốn là một container;
2. cài Incus từ kho của Ubuntu, với ổ ZFS dùng hết đĩa trừ lại 15 GB, và một mạng riêng;
3. kết nối máy chủ, máy chủ hiện ra trên trang;
4. tạo mẫu `ubuntu-desktop` từ các gói của Ubuntu, có Xfce và Google Chrome.

| Máy chủ | Số máy 3 GB (Cơ bản) | Số máy 4 GB (Nhỏ) |
| --- | --- | --- |
| RAM 8 GB, ổ 150 GB | 2 | 1 |
| 12 GB, 200 GB | 3 | 2 |
| 24 GB, 400 GB | 7 | 4 |
| 48 GB, 800 GB | 15 | 9 |

Máy chủ giữ lại 1,5 GB RAM cho nó. RAM và ổ đĩa không bao giờ hứa cho hai người; CPU thì dùng chung. Không phải mở cổng nào. Cách
tách các máy với nhau: xem [docs/security.md](../docs/security.md).

- **Mỗi máy chủ một công ty.** Các máy dùng chung phần lõi của máy chủ. Người của công ty khác nhau phải ở máy chủ khác nhau.
- **Sao lưu** gồm file của người dùng, có mã hoá, gửi tới `PC_BACKUP_REMOTE`, nằm ngoài máy chủ. Chưa đặt thì chưa có sao lưu. Mất
  máy chủ thì cấp máy trên máy chủ khác rồi khôi phục file vào đó.
- **Cập nhật:** Ubuntu tự cập nhật trên máy chủ và trong từng máy. Chạy lại lệnh không có `--code` để cập nhật `pc-host`, thêm
  `--ubuntu-template` để có mẫu mới.
- **Gỡ:** `--uninstall` ngắt máy chủ khỏi hệ và để nguyên các máy; lệnh in ra cách xoá hẳn.

### Máy chủ Ubuntu đang chạy việc khác

Khi không có máy chủ riêng, có thể đặt vài máy nhẹ bên cạnh những gì đang chạy, ví dụ Docker. Chọn **VPS Ubuntu đang chạy việc
khác**, lệnh sẽ kết thúc bằng `--platform incus --beside`. Cần còn trống 8 GB RAM, 24 GB ổ đĩa và nhân có ZFS (nhân của Ubuntu
có sẵn).

- **Phần nó lấy, chốt một lần:** một nửa RAM đang trống lúc cài, và phần ổ đĩa trống trừ lại 13 GB, tối đa 60 GB. Còn trống 20 GB
  RAM và 26 GB ổ thì được hai máy nhẹ (3 GB RAM, 4 GB cho file riêng của mỗi người).
- **Phần nó thêm vào:** Incus và các gói đi kèm từ kho Ubuntu, một mạng riêng, dịch vụ `pc-host-firewall` với bốn luật `iptables` chỉ
  nói về mạng đó, và `pc-host`. Không khởi động lại gì, không gỡ gói nào, cài đặt của Docker và ufw giữ nguyên.
- **Ai được ưu tiên:** khi CPU hoặc ổ đĩa bận, việc đang chạy sẵn được trước.
- **Các máy vào được đâu:** internet. Không vào được container, cổng của container, máy chủ, hay mạng nội bộ (kể cả Tailscale).
- **Điều còn lại:** mọi thứ dùng chung phần lõi của máy chủ. Chỉ cấp cho người bạn tin tưởng, hoặc để dùng thử.
- **Gỡ hết:** `curl -fsSL https://gw.example.com/install/linux | sudo sh -s -- --uninstall --purge --delete-computers` xoá các máy
  cùng file bên trong, ổ, mạng, các luật và những gói đã cài kèm.

### Proxmox VE

```sh
curl -fsSL https://gw.example.com/install/linux | sudo sh -s -- --code PCR-XXXX-XXXX-XXXX
```

Bộ cài sẽ:

1. cài Node.js 22 vào `/opt/pc-host/node` (kiểm tra SHA-256 với nodejs.org);
2. tải `pc-host` từ gateway (`/downloads/pc-host.mjs`, kiểm tra SHA-256);
3. trên Proxmox VE, tạo người dùng `pc-host@pve` với các vai trò `PVEVMAdmin`, `PVEDatastoreUser`, `PVEAuditor`
   (và `PVESDNUser` trên PVE 8) cùng một API token, đồng thời tin cậy `/etc/pve/pve-root-ca.pem`;
4. đăng ký máy chủ (cấu hình ở `/etc/pc-host/config.json`, quyền 0600, thuộc người dùng `pc-host`);
5. cài dịch vụ systemd `pc-host.service` (chạy bằng `pc-host`, `ProtectSystem=strict`, không có capability nào).

Tuỳ chọn: `--server URL`, `--name TÊN`, `--platform proxmox|incus|pc|mock`, `--pve-token-id ID --pve-token-secret SECRET`
(dùng token có sẵn), `--pve-node`, `--pve-storage` (mặc định `local-lvm`), `--pve-backup-storage` (mặc định `local`),
`--pve-bridge` (mặc định `vmbr0`), `--no-service`, `--uninstall [--purge]`. Chạy lại bộ cài để nâng cấp agent.

Thao tác hằng ngày:

```sh
pc-host status                 # trạng thái kết nối, heartbeat gần nhất, tác vụ đang chạy
journalctl -u pc-host -f       # log (JSON)
systemctl restart pc-host
```

#### Mẫu máy

Máy mới được chép từ một mẫu. Máy chủ có mẫu nào thì mẫu đó tự hiện trong **Máy tính › Mẫu máy**.

**Ubuntu**, làm sẵn (10 đến 30 phút):

```sh
curl -fsSL https://gw.example.com/install/linux | sudo sh -s -- --ubuntu-template
```

Lệnh tải bản Ubuntu 24.04 cho máy ảo (có kiểm tra checksum), cài màn hình Xfce, Google Chrome và dịch vụ của Private Compute vào
đó, rồi đăng ký thành mẫu `ubuntu-desktop` trong Proxmox VE. Chạy lại để có bản mới. `--pve-storage` và `--pve-bridge` chọn ổ và
mạng cho các máy tạo ra.

**Windows**, dùng bản quyền và phần mềm của bạn: dựng một máy ảo Windows bản Pro, cài QEMU guest agent từ đĩa VirtIO, bật *QEMU
Guest Agent* trong phần Options, chạy Sysprep với tệp trả lời để bỏ qua các câu hỏi lần đầu, rồi chuyển thành mẫu. Dòng đầu của
phần ghi chú được hiện làm danh sách phần mềm.

Khi tạo máy, tài khoản `pc` trên máy nhận một mật khẩu ngẫu nhiên chỉ hệ thống biết, lưu dạng mã hoá: người dùng mở máy không
phải gõ mật khẩu. Máy cần nhận được địa chỉ qua DHCP, và máy chủ phải vào được cổng 3389 của nó. AI agent chỉ dùng máy Ubuntu.

### Windows Server / Hyper-V

Mở **Windows PowerShell 5.1** với quyền quản trị:

```powershell
iwr https://gw.example.com/install/win -UseBasicParsing | iex; Install-PcHost -Code PCR-XXXX-XXXX-XXXX
```

Bộ cài đặt Node.js 22 và `pc-host` vào `C:\Program Files\PrivateCompute`, giới hạn thư mục
`C:\ProgramData\PrivateCompute` (cấu hình và token) chỉ cho SYSTEM và Administrators, đăng ký máy chủ và cài dịch vụ
Windows `pc-host`. Dịch vụ là một trình bao nhỏ được biên dịch ngay trên máy bằng .NET Framework (không dùng NSSM hay
phần mềm bên thứ ba): tự khởi động (trễ), tự chạy lại khi lỗi qua `sc.exe failure`, dừng nhẹ nhàng.
Log: `C:\ProgramData\PrivateCompute\pc-host.log`.

```powershell
pc-host status
Restart-Service pc-host
Uninstall-PcHost            # thêm -Purge để xoá cấu hình
```

Hyper-V tạo máy Windows từ các ổ `.vhdx` trong `C:\ProgramData\PrivateCompute\Templates` (đổi thư mục bằng `--template-path`).
Mỗi ổ là một mẫu; tệp `.txt` cùng tên ghi phần mềm có sẵn. Chuẩn bị ổ bằng Sysprep như trên.

Việc tạo tài khoản trong máy mới dùng PowerShell Direct, cần một thông tin đăng nhập quản trị của máy khách mà tài khoản dịch vụ
(LocalSystem) đọc được. Tạo một lần trong ngữ cảnh SYSTEM, ví dụ:

```powershell
$cred = Get-Credential   # tài khoản quản trị bên trong các mẫu máy
$xml = 'C:\ProgramData\PrivateCompute\guest-credential.xml'
$tmp = "$env:TEMP\pc-cred.xml"; $cred | Export-Clixml $tmp   # tạm thời, mã hoá theo người dùng hiện tại
# Xuất lại bằng SYSTEM để DPAPI gắn với tài khoản dịch vụ:
$action = New-ScheduledTaskAction -Execute powershell.exe -Argument "-NoProfile -Command `"Import-Clixml '$tmp' | Export-Clixml '$xml'`""
Register-ScheduledTask -TaskName pc-cred -Action $action -User SYSTEM -RunLevel Highest | Start-ScheduledTask
```

(Tệp tạm phải đọc được bởi SYSTEM; xoá tệp tạm và tác vụ sau khi xong.)

### Một máy hoặc VPS Ubuntu cho một người

Bấm **Thêm máy tính công ty**, chọn **Máy hoặc VPS Ubuntu**, chép lệnh rồi chạy bằng root trên máy đó (Ubuntu 24.04, từ 4 GB
bộ nhớ). Lệnh cài màn hình Xfce, Google Chrome và `pc-host`, tạo tài khoản `pc` rồi in mật khẩu ra **một lần**. Màn hình chỉ
nghe trên chính máy đó, không mở cổng nào. Thêm `--user TÊN` để đặt tên tài khoản khác. Gỡ phần kết nối: `--uninstall --purge`.

### PC văn phòng (Windows Pro, Enterprise)

Nhân viên hoặc quản trị bấm **Thêm PC văn phòng** và tải `PrivateCompute-Setup.exe`. Tên tệp đã chứa địa chỉ gateway và
mã dùng một lần nên không phải nhập gì. Bộ cài đặt dịch vụ `pc-host`, bật Remote Desktop (có NLA) và không mở cổng
tường lửa nào. Cài hàng loạt: `PrivateCompute-Setup.exe /S /SERVER=https://gw.example.com /CODE=PCR-…` (mỗi máy một mã).
Windows Home không hỗ trợ.

Image gateway tự build bộ cài này. Để ký số, cần chứng thư ký mã của công ty:

```sh
docker build -f deploy/Dockerfile.gateway --secret id=win_pfx,src=cert.pfx --secret id=win_pass,src=password.txt \
  -t private-compute/gateway .
```

### Dùng thử không cần máy ảo hoá

`--platform mock` (Linux) hoặc `-Platform mock` (Windows) cài một trình ảo hoá mô phỏng: máy được tạo trong vài giây,
và thao tác tệp của AI agent chạy trên một thư mục sandbox thật cho từng máy.

## 4. Giám sát

- `GET /health` → `{"status":"ok","hosts":N,"jobListener":true}` (trả 503 khi đang tắt).
- `GET /metrics` (định dạng Prometheus): `pc_gateway_connected_hosts`, `pc_gateway_messages_per_second`,
  `pc_gateway_messages_received_total{type}`, `pc_gateway_heartbeat_flush_seconds`, `…_flush_max_seconds`,
  `pc_gateway_heartbeat_lag_seconds`, `pc_gateway_jobs_dispatched_total{type}`, `pc_gateway_mcp_tool_calls_total{tool,result}`,
  `pc_gateway_desktop_sessions_active`, `process_resident_memory_bytes`, `process_cpu_seconds_total`.

Kiểm thử tải (`npm run scale -w @pc/gateway`): 4.200 host agent kết nối đồng thời, heartbeat mỗi 5 giây trên 2 vCPU —
kết quả ở `tests/load/results/gateway-scale.json`.

## 5. Đã kiểm chứng ở đâu

- Gateway, host agent, driver và giao thức: kiểm thử đơn vị + tích hợp (PostgreSQL thật, WebSocket thật, client MCP SDK).
- Driver máy chủ Ubuntu: chạy với bản giả lập API của Incus, và chạy thật từ lệnh trên trang tới lúc làm việc trong trình duyệt, trên
  Ubuntu 24.04 có nhân riêng (`tests/e2e/vps-lab`, trong QEMU). Chưa thử trên VPS đi thuê.
- Driver Proxmox: chạy với bản giả lập REST API của Proxmox VE, và với máy ảo QEMU thật đứng sau một bản thay thế nhỏ của API
  đó (`tests/e2e/pve-lab`). Driver Hyper-V: kiểm tra lệnh PowerShell sinh ra và phân tích dữ liệu mẫu. Cả hai chưa chạy trên
  máy chủ Proxmox VE hay Hyper-V thật, và chưa khởi động máy ảo Windows nào.
- `install-host-agent.sh`: chạy trọn vẹn trong kiểm thử (tải về, kiểm tra checksum, trình bao, đăng ký bằng người dùng
  không đặc quyền, agent kết nối, nâng cấp, gỡ cài đặt) với `--no-service`; unit systemd được rà soát.
- `install-host-agent.ps1`, các Dockerfile và `docker-compose.yml`: rà soát và kiểm tra cú pháp (đã phân tích YAML);
  môi trường build không có Docker và Windows nên chưa build image tại đó.
