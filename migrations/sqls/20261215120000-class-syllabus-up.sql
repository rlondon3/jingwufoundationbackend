-- A class's syllabus: formatted text (HTML, cleaned on save) shown on its
-- own public page, linked from the class card. NULL = no syllabus.
ALTER TABLE classes ADD COLUMN syllabus TEXT DEFAULT NULL;
ALTER TABLE classes ADD COLUMN syllabus_updated_at TIMESTAMP DEFAULT NULL;
