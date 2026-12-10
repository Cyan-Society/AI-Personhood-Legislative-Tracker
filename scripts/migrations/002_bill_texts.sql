-- Plain text of the bill documents fetched with LegiScan's getBillText, so a document
-- that has not changed (same doc_id and text_hash) is not fetched again.
CREATE TABLE IF NOT EXISTS bill_texts (
  doc_id INTEGER PRIMARY KEY,
  bill_id INTEGER NOT NULL,
  text_hash TEXT,
  mime TEXT,
  doc_date TEXT,
  doc_type TEXT,
  content TEXT NOT NULL,
  fetched_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_bill_texts_bill ON bill_texts(bill_id);
