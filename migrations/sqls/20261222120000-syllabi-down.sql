ALTER TABLE classes ADD COLUMN syllabus TEXT DEFAULT NULL;
ALTER TABLE classes ADD COLUMN syllabus_updated_at TIMESTAMP DEFAULT NULL;
ALTER TABLE curriculum_stages ADD COLUMN protected_syllabus TEXT;

UPDATE classes c SET syllabus = s.content, syllabus_updated_at = s.updated_at FROM syllabi s WHERE s.id = c.syllabus_id;
UPDATE curriculum_stages st SET protected_syllabus = s.content FROM syllabi s WHERE s.id = st.syllabus_id AND st.is_protected;
UPDATE curriculum_stages st SET link_url = '/classes/' || c.id || '/syllabus'
FROM classes c WHERE NOT st.is_protected AND st.link_url IS NULL AND st.syllabus_id IS NOT NULL AND c.syllabus_id = st.syllabus_id;

ALTER TABLE curriculum_stages DROP COLUMN syllabus_id;
ALTER TABLE classes DROP COLUMN syllabus_id;
DROP TABLE syllabi;
