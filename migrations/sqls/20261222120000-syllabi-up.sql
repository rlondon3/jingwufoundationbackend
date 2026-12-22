-- Syllabi as their own documents (admin > Syllabus), each linked to any
-- number of classes and curriculum stages. A class or stage shows the one it
-- links to. The syllabi that lived on classes and on the protected curriculum
-- stages move here unchanged.
CREATE TABLE syllabi (
	id SERIAL PRIMARY KEY,
	title TEXT NOT NULL,
	content TEXT,
	created_at TIMESTAMP NOT NULL DEFAULT NOW(),
	updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

ALTER TABLE classes ADD COLUMN syllabus_id INTEGER REFERENCES syllabi(id) ON DELETE SET NULL;
ALTER TABLE curriculum_stages ADD COLUMN syllabus_id INTEGER REFERENCES syllabi(id) ON DELETE SET NULL;

-- Class syllabi
ALTER TABLE syllabi ADD COLUMN moved_class_id INTEGER;
INSERT INTO syllabi (title, content, created_at, updated_at, moved_class_id)
SELECT class_name || ' Syllabus', syllabus, COALESCE(syllabus_updated_at, NOW()), COALESCE(syllabus_updated_at, NOW()), id
FROM classes WHERE syllabus IS NOT NULL;
UPDATE classes c SET syllabus_id = s.id FROM syllabi s WHERE s.moved_class_id = c.id;

-- Protected stages' syllabi
ALTER TABLE syllabi ADD COLUMN moved_stage_key TEXT;
INSERT INTO syllabi (title, content, updated_at, moved_stage_key)
SELECT title || ' Syllabus', protected_syllabus, updated_at, stage_key
FROM curriculum_stages WHERE protected_syllabus IS NOT NULL;
UPDATE curriculum_stages st SET syllabus_id = s.id FROM syllabi s WHERE s.moved_stage_key = st.stage_key;

-- Public stages linked to a class's syllabus page link to that syllabus
UPDATE curriculum_stages st SET syllabus_id = c.syllabus_id, link_url = NULL
FROM classes c
WHERE st.syllabus_id IS NULL AND NOT st.is_protected AND c.syllabus_id IS NOT NULL
  AND st.link_url = '/classes/' || c.id || '/syllabus';

ALTER TABLE syllabi DROP COLUMN moved_class_id;
ALTER TABLE syllabi DROP COLUMN moved_stage_key;
ALTER TABLE classes DROP COLUMN syllabus;
ALTER TABLE classes DROP COLUMN syllabus_updated_at;
ALTER TABLE curriculum_stages DROP COLUMN protected_syllabus;
