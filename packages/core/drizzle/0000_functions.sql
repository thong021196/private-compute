-- Custom SQL migration: extensions + diacritic folding used by generated search columns.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
-- pc_fold(text): NFC-normalise, strip Vietnamese/Latin diacritics (đ→d), lowercase.
-- IMMUTABLE so it can back STORED generated columns and indexes. Mirrors fold() in src/lib/text.ts.
CREATE OR REPLACE FUNCTION pc_fold(t text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $fn$
  SELECT lower(translate(normalize(t, NFC),
    'àÀáÁảẢãÃạẠăĂằẰắẮẳẲẵẴặẶâÂầẦấẤẩẨẫẪậẬèÈéÉẻẺẽẼẹẸêÊềỀếẾểỂễỄệỆìÌíÍỉỈĩĨịỊòÒóÓỏỎõÕọỌôÔồỒốỐổỔỗỖộỘơƠờỜớỚởỞỡỠợỢùÙúÚủỦũŨụỤưƯừỪứỨửỬữỮựỰỳỲýÝỷỶỹỸỵỴđĐäÄëËïÏöÖüÜÿŸçÇñÑåÅøØāĀēĒīĪōŌūŪčČďĎěĚňŇřŘšŠťŤžŽźŹżŻłŁąĄęĘćĆńŃśŚőŐ',
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaeeeeeeeeeeeeeeeeeeeeeeiiiiiiiiiioooooooooooooooooooooooooooooooooouuuuuuuuuuuuuuuuuuuuuuyyyyyyyyyyddaaeeiioouuyyccnnaaooaaeeiioouuccddeennrrssttzzzzzzllaaeeccnnssoo'))
$fn$;
