-- Disciples (the 6th generation on /lineage) and what the instructor shares
-- with them on the disciples' page (/disciples, opened with one shared code).
CREATE TABLE disciples (
	id SERIAL PRIMARY KEY,
	name TEXT NOT NULL,
	chinese_name TEXT,
	pinyin TEXT,
	focus TEXT NOT NULL DEFAULT '',
	photo_url TEXT,
	bio TEXT,
	-- A video page address or embed code as entered; video_src is the player address made from it
	video_input TEXT,
	video_src TEXT,
	display_order INTEGER NOT NULL DEFAULT 0,
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO disciples (name, chinese_name, pinyin, focus, display_order) VALUES
	('Paul Holcomb', NULL, NULL, 'Song Style Xingyiquan', 1),
	('Li Xiangyuan', '李翔远', 'Lǐ Xiángyuǎn', 'Song Style Xingyiquan', 2),
	('Gene K. Fong', NULL, NULL, 'Neigong', 3),
	('John A. Heilbron', NULL, NULL, 'Neigong', 4),
	('Richard Hicks Jr.', NULL, NULL, 'Song Style Xingyiquan', 5),
	('Steven W. Kregger', NULL, NULL, 'Neigong', 6),
	('Kwong Shuet Yiu', NULL, NULL, 'Neigong', 7);

CREATE TABLE disciple_items (
	id SERIAL PRIMARY KEY,
	kind TEXT NOT NULL CHECK (kind IN ('note', 'file', 'video', 'link')),
	title TEXT NOT NULL,
	body TEXT,
	-- file: the uploaded file's address; link: the address; video: as entered
	url TEXT,
	video_src TEXT,
	file_name TEXT,
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
