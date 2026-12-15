-- A class's grading rubric: formatted text (HTML, cleaned on save) shown on
-- its own public page next to the syllabus. NULL = none.
ALTER TABLE classes ADD COLUMN grading_rubric TEXT DEFAULT NULL;
ALTER TABLE classes ADD COLUMN grading_rubric_updated_at TIMESTAMP DEFAULT NULL;
