-- Wrong curriculum access codes, per client IP per day (Pacific): 5 allowed
CREATE TABLE IF NOT EXISTS curriculum_code_attempts (
    ip TEXT NOT NULL,
    day DATE NOT NULL,
    failures INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (ip, day)
);
