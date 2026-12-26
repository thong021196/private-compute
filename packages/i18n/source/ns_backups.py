NS = 'backups'
M = {
  'title': ('Backups', 'Sao lưu'),
  'sub': ('Virtual computers are copied every night: restore one file or the whole computer.', 'Máy ảo được sao lưu mỗi đêm: lấy lại được từng file hoặc cả máy.'),
  'runNow': ('Back up now', 'Sao lưu ngay'),
  'started': ('Backing up {count, plural, one {# computer} other {# computers}}. People keep working as usual', 'Đang sao lưu {count} máy. Người dùng vẫn làm việc bình thường'),
  'where': ('Copies are kept in the backup storage of the server each computer runs on. Point that storage at a NAS or another machine so a failed server doesn’t take the copies with it. The system doesn’t delete old copies: set a limit on the storage itself.', 'Bản sao nằm ở nơi lưu bản sao lưu của chính máy chủ chạy máy đó. Hãy đặt nơi lưu này trên ổ NAS hoặc máy khác, để máy chủ hỏng thì bản sao vẫn còn. Hệ thống không tự xoá bản cũ: hãy đặt giới hạn ngay trên nơi lưu.'),
  'computers': ('Files on added Ubuntu computers are encrypted and copied once a day while the computer is on. Copies are kept for 7 days, 5 weeks and 6 months. Windows PCs aren’t backed up yet.', 'File trên máy Ubuntu tự thêm được mã hoá và sao lưu mỗi ngày một lần khi máy bật. Giữ các bản của 7 ngày, 5 tuần và 6 tháng gần nhất. PC Windows chưa được sao lưu.'),
  'computersOff': ('Computers people add themselves aren’t backed up: this installation has no storage for them yet.', 'Máy tự thêm chưa được sao lưu: hệ thống này chưa có nơi lưu cho chúng.'),
  'stat': {
    'last': ('Last backup', 'Lần gần nhất'),
    'none': ('No backup yet', 'Chưa có bản sao lưu'),
  },
  'sch': {
    'title': ('Virtual computers', 'Máy ảo'),
    'when': ('Back up at', 'Sao lưu lúc'),
    'daily': ('Every day at 23:00', 'Hằng ngày lúc 23:00'),
    'twice': ('Twice a day', 'Hai lần mỗi ngày'),
    'foot': ('People keep working while backups run', 'Người dùng vẫn làm việc khi đang sao lưu'),
  },
  'per': {
    'title': ('Each computer', 'Từng máy'),
    'last': ('Last backup', 'Lần cuối'),
    'size': ('Changed', 'Thay đổi'),
    'result': ('Result', 'Kết quả'),
    'st': {
      'none': ('Not run yet', 'Chưa chạy'),
      'pending': ('Waiting for tonight', 'Chờ đêm nay'),
    },
    'emptyT': ('Nothing to back up yet', 'Chưa có máy nào để sao lưu'),
    'emptyD': ('Virtual computers are backed up automatically.', 'Máy ảo tự được sao lưu.'),
    'foot': ('{count, plural, one {# computer} other {# computers}}', '{count} máy'),
    'restoreLink': ('Restore files from each computer’s page', 'Lấy lại file ở trang từng máy'),
    'restore': ('Restore', 'Khôi phục'),
    'restoreFor': ('Restore {name}', 'Khôi phục {name}'),
  },
}
