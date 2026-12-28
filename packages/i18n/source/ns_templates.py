NS = 'templates'
M = {
  'intro': ('A template is a pre-built computer with software. Computers provisioned from it come with the software ready, nothing to reinstall.', 'Mẫu là máy dựng sẵn phần mềm. Cấp máy từ mẫu thì máy mới có ngay phần mềm, không phải cài lại.'),
  'usedBy': ('Used by {count, plural, one {# computer} other {# computers}}', 'Đang dùng cho {count} máy'),
  'use': ('Use this template', 'Dùng mẫu này'),
  'noApps': ('No extra software', 'Không cài thêm phần mềm'),
  'emptyT': ('No templates yet', 'Chưa có mẫu máy'),
  'emptyD': ('Make one on your server as described below. It appears here by itself within a minute.', 'Tạo mẫu trên máy chủ theo hướng dẫn bên dưới. Mẫu tự hiện ở đây trong khoảng một phút.'),
  'emptyMember': ('Your admin prepares them on the server.', 'Quản trị viên chuẩn bị mẫu trên máy chủ.'),
  'how': {
    'title': ('How to make a template', 'Cách tạo mẫu máy'),
    'ubuntu': ('Ubuntu, ready-made', 'Ubuntu, làm sẵn'),
    'ubuntuD': ('An Ubuntu server makes this one by itself. On Proxmox, paste this in the server’s shell. Run it again any time for a fresh one. It downloads Ubuntu, installs a desktop and a browser and makes the template. It takes 10 to 30 minutes. AI agents need this one.', 'Máy chủ Ubuntu tự tạo mẫu này. Với Proxmox, dán lệnh vào cửa sổ dòng lệnh của máy chủ. Muốn có bản mới thì chạy lại lúc nào cũng được. Lệnh tải Ubuntu, cài màn hình làm việc và trình duyệt rồi tạo mẫu. Mất 10 đến 30 phút. AI agent cần mẫu này.'),
    'copy': ('Copy command', 'Sao chép lệnh'),
    'windows': ('Windows, with your own licence and software', 'Windows, dùng bản quyền và phần mềm của bạn'),
    'proxmox': ('Proxmox: set up a virtual machine with Windows Pro and the software people need, install the QEMU guest agent from the VirtIO drivers disc, turn on “QEMU Guest Agent” in its options, prepare it with Sysprep and choose “Convert to template”.', 'Proxmox: tạo một máy ảo Windows bản Pro và cài phần mềm mọi người cần, cài QEMU guest agent từ đĩa VirtIO, bật “QEMU Guest Agent” trong phần Options, chuẩn bị bằng Sysprep rồi chọn “Convert to template”.'),
    'hyperv': ('Hyper-V: prepare a virtual machine the same way and copy its .vhdx disk to C:\\ProgramData\\PrivateCompute\\Templates.', 'Hyper-V: chuẩn bị máy ảo tương tự rồi chép ổ đĩa .vhdx của nó vào C:\\ProgramData\\PrivateCompute\\Templates.'),
  },
}
