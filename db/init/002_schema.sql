-- NUSAskify schema: documents -> chunks, plus query_logs.
-- Runs once, on a fresh database volume (see README).

-- One uploaded file = one version of one policy.
CREATE TABLE documents (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   text        NOT NULL CHECK (tenant_id <> ''),
  doc_key     text        NOT NULL,              -- shared by every version of one policy, e.g. 'annual-leave'
  title       text        NOT NULL,
  version     integer     NOT NULL CHECK (version >= 1),
  valid_from  date        NOT NULL,
  valid_to    date,                              -- NULL = no end date
  status      text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired')),
  file_name   text        NOT NULL,
  file_type   text        NOT NULL CHECK (file_type IN ('pdf', 'docx')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  UNIQUE (tenant_id, doc_key, version)
);

-- A policy has at most one current version.
CREATE UNIQUE INDEX documents_one_active_version
  ON documents (tenant_id, doc_key)
  WHERE status = 'active';

-- Each document is chunked twice (once per strategy) so the two can be compared.
CREATE TABLE chunks (
  id           integer      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  document_id  integer      NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  strategy     text         NOT NULL CHECK (strategy IN ('structure', 'semantic')),
  chunk_index  integer      NOT NULL CHECK (chunk_index >= 0),
  content      text         NOT NULL,
  embedding    vector(1024) NOT NULL,            -- must match the embedding model (qwen3-embedding:0.6b)
  UNIQUE (document_id, strategy, chunk_index)
);

-- One row per /api/search or /api/ask call. No foreign keys: a log must
-- survive the deletion of the documents it mentions.
CREATE TABLE query_logs (
  id                   integer     GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id            text        NOT NULL,
  endpoint             text        NOT NULL CHECK (endpoint IN ('search', 'ask')),
  question             text        NOT NULL,
  document_ids         integer[]   NOT NULL,     -- documents the user selected
  strategy             text        NOT NULL CHECK (strategy IN ('structure', 'semantic')),
  top_k                integer     NOT NULL,
  retrieved_chunk_ids  integer[]   NOT NULL,     -- best first
  scores               real[]      NOT NULL,     -- cosine similarity, same order
  status               text        CHECK (status IN ('answered', 'not_enough_info')),  -- 'ask' only
  answer               text,                                                           -- 'ask' only
  cited_chunk_ids      integer[],                                                      -- 'ask' only
  created_at           timestamptz NOT NULL DEFAULT now(),
  CHECK (cardinality(retrieved_chunk_ids) = cardinality(scores)),
  CHECK (cited_chunk_ids <@ retrieved_chunk_ids) -- a citation must point to a retrieved chunk
);
