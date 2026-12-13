-- Schema for the http fixture server (world/typescript/src/services/http/, fixtures/http/v1/).
-- curl and wget fetch from it by URL rather than through a mount, so what it
-- serves is a table of fixed responses: path, status, content type and body.
-- They were module constants in the python fake this replaces, and holding
-- them as rows is what makes adding a status code or a payload a fixture edit.
--
-- Three routes are behaviour rather than data and stay in code: /redirect
-- answers a Location, /echo reports the request back, and /form parses one.

CREATE TABLE "HttpResponse" (
  "tenant" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "status" INTEGER NOT NULL,
  -- Spelled exactly as the header goes out, charset included, because aiohttp
  -- appended one only where the handler passed text and the goldens were
  -- recorded against that.
  "contentType" TEXT NOT NULL,
  -- "utf8" for a body a human should be able to read in the fixture, "base64"
  -- for one that is not text at all. One column and a spelling beats two
  -- nullable columns whose invariant nothing states.
  "encoding" TEXT NOT NULL DEFAULT 'utf8',
  "body" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  PRIMARY KEY ("tenant", "path")
);
