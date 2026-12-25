NS = 'backups'
M = {
  'title': ('Backups', 'Sao lưu'),
  'sub': ('Virtual computers are copied every night. Restore one file or the whole computer.', 'Máy ảo được sao lưu mỗi đêm. Lấy lại được từng file hoặc cả máy.'),
  'runNow': ('Back up now', 'Sao lưu ngay'),
  'started': ('Backing up {count, plural, one {# computer} other {# computers}}. People keep working as usual', 'Đang sao lưu {count} máy. Người dùng vẫn làm việc bình thường'),
  'where': ('Copies are kept in the backup storage of the server each computer runs on. Point that storage at a NAS or another machine so a failed server doesn’t take the copies with it. The system doesn’t delete old copies: set a limit on the storage itself.', 'Bản sao nằm ở nơi lưu bản sao lưu của chính máy chủ chạy máy đó. Hãy đặt nơi lưu này trên ổ NAS hoặc máy khác, để máy chủ hỏng thì bản sao vẫn còn. Hệ thống không tự xoá bản cũ: hãy đặt giới hạn ngay trên nơi lưu.'),
  'stat': {
    'last': ('Last backup', 'Lần gần nhất'),
    'none': ('No backup yet', 'Chưa có bản sao lưu'),
  },
  'sch': {
    'title': ('Schedule', 'Lịch sao lưu'),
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
    'emptyT': ('No virtual computers yet', 'Chưa có máy ảo'),
    'emptyD': ('Backups start automatically for every new computer.', 'Máy mới tự được sao lưu theo chính sách.'),
    'foot': ('{count, plural, one {# virtual computer} other {# virtual computers}}. Physical PCs aren’t backed up as a whole.', '{count} máy ảo. Máy thật không sao lưu cả máy.'),
    'restoreLink': ('Restore files from each computer’s page', 'Lấy lại file ở trang từng máy'),
    'restore': ('Restore', 'Khôi phục'),
    'restoreFor': ('Restore {name}', 'Khôi phục {name}'),
  },
}
