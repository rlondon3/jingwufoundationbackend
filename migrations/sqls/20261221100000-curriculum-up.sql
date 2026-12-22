-- The curriculum page (/curriculum): a fixed diagram of stages, each with
-- text and an optional syllabus link set in the admin dashboard. Protected
-- stages (the focus tracks) hold their own syllabus, opened with a code the
-- admin sets; changing the code (code_hash) locks out earlier visitors.
CREATE TABLE curriculum_stages (
	stage_key TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	subtitle TEXT,
	description TEXT,
	link_url TEXT,
	link_label TEXT,
	is_protected BOOLEAN NOT NULL DEFAULT FALSE,
	protected_syllabus TEXT,
	code_hash TEXT,
	code_set_at TIMESTAMP,
	display_order INTEGER NOT NULL DEFAULT 0,
	updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

INSERT INTO curriculum_stages (stage_key, title, is_protected, display_order) VALUES
	('basics', 'Basics of Martial Arts', FALSE, 0),
	('neigong_1', 'Level 1 Neigong', FALSE, 1),
	('taijiquan', 'Taijiquan', FALSE, 2),
	('xingyiquan', 'Xingyiquan', FALSE, 3),
	('focus_neigong', 'Focused Study: Neigong', TRUE, 4),
	('focus_song_xingyiquan', 'Focused Study: Song-style Xingyiquan', TRUE, 5);
