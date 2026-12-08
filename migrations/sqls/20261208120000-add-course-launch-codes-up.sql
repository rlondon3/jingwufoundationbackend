/* A discount code for a course, emailed to people who sign up for the
   newsletter from that course's page. Kept out of the courses table so
   public course queries (SELECT c.*) can never return it. */
CREATE TABLE course_launch_codes (
  course_id INTEGER PRIMARY KEY REFERENCES courses(id) ON DELETE CASCADE,
  code VARCHAR(64) NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

/* When each inbox (gift_key spelling) was last sent a course's code, so
   repeat sign-ups can't flood an inbox */
CREATE TABLE course_launch_code_emails (
  course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  email_key VARCHAR(320) NOT NULL,
  sent_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (course_id, email_key)
);
