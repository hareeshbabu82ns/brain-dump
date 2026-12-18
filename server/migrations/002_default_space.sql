-- A fresh database has no spaces, and the apps can't capture anything without one. Create an
-- "Inbox" space the first time only: once any space exists (even a deleted one), this does nothing.
INSERT INTO spaces (name, kind)
SELECT 'Inbox', 'normal'
WHERE NOT EXISTS (SELECT 1 FROM spaces);
