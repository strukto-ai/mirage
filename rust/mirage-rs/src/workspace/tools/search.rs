// Adapted from stop-words 0.9.0 (https://github.com/cmccomb/rust-stopwords),
// MIT OR Apache-2.0: STOP_WORDS is its NLTK English list. See
// licenses/third_party/stop-words.txt.

use std::collections::HashSet;

use bm25::{Embedder, EmbedderBuilder, Scorer, Tokenizer};
use rust_stemmers::{Algorithm, Stemmer};
use serde::Deserialize;
use unicode_segmentation::UnicodeSegmentation;

use crate::{Stream, StreamError, parse_config};

/// NLTK's English stop words, the words Codex's tool search skips.
const STOP_WORDS: [&str; 179] = [
    "i",
    "me",
    "my",
    "myself",
    "we",
    "our",
    "ours",
    "ourselves",
    "you",
    "you're",
    "you've",
    "you'll",
    "you'd",
    "your",
    "yours",
    "yourself",
    "yourselves",
    "he",
    "him",
    "his",
    "himself",
    "she",
    "she's",
    "her",
    "hers",
    "herself",
    "it",
    "it's",
    "its",
    "itself",
    "they",
    "them",
    "their",
    "theirs",
    "themselves",
    "what",
    "which",
    "who",
    "whom",
    "this",
    "that",
    "that'll",
    "these",
    "those",
    "am",
    "is",
    "are",
    "was",
    "were",
    "be",
    "been",
    "being",
    "have",
    "has",
    "had",
    "having",
    "do",
    "does",
    "did",
    "doing",
    "a",
    "an",
    "the",
    "and",
    "but",
    "if",
    "or",
    "because",
    "as",
    "until",
    "while",
    "of",
    "at",
    "by",
    "for",
    "with",
    "about",
    "against",
    "between",
    "into",
    "through",
    "during",
    "before",
    "after",
    "above",
    "below",
    "to",
    "from",
    "up",
    "down",
    "in",
    "out",
    "on",
    "off",
    "over",
    "under",
    "again",
    "further",
    "then",
    "once",
    "here",
    "there",
    "when",
    "where",
    "why",
    "how",
    "all",
    "any",
    "both",
    "each",
    "few",
    "more",
    "most",
    "other",
    "some",
    "such",
    "no",
    "nor",
    "not",
    "only",
    "own",
    "same",
    "so",
    "than",
    "too",
    "very",
    "s",
    "t",
    "can",
    "will",
    "just",
    "don",
    "don't",
    "should",
    "should've",
    "now",
    "d",
    "ll",
    "m",
    "o",
    "re",
    "ve",
    "y",
    "ain",
    "aren",
    "aren't",
    "couldn",
    "couldn't",
    "didn",
    "didn't",
    "doesn",
    "doesn't",
    "hadn",
    "hadn't",
    "hasn",
    "hasn't",
    "haven",
    "haven't",
    "isn",
    "isn't",
    "ma",
    "mightn",
    "mightn't",
    "mustn",
    "mustn't",
    "needn",
    "needn't",
    "shan",
    "shan't",
    "shouldn",
    "shouldn't",
    "wasn",
    "wasn't",
    "weren",
    "weren't",
    "won",
    "won't",
    "wouldn",
    "wouldn't",
];

/// The words of a text as Codex's tool search reads them, by the bm25
/// crate's default English tokenizer less its transliteration of non-ASCII
/// letters: lower case, split at Unicode word boundaries, stop words dropped
/// and each word stemmed by Snowball's English stemmer.
struct Words {
    stemmer: Stemmer,
    stop: HashSet<&'static str>,
}

impl Words {
    fn new() -> Self {
        Self {
            stemmer: Stemmer::create(Algorithm::English),
            stop: STOP_WORDS.into_iter().collect(),
        }
    }
}

impl Tokenizer for Words {
    fn tokenize(&self, text: &str) -> Vec<String> {
        let lower = text.to_lowercase();
        lower
            .unicode_words()
            .filter(|word| !word.is_empty() && !self.stop.contains(word))
            .map(|word| self.stemmer.stem(word).into_owned())
            .collect()
    }
}

/// The indices of `documents` holding a word of `query`, best first by the
/// BM25 Codex's tool search scores with (k1 1.2, b 0.75, the average length
/// fit to the documents), ties in document order.
fn rank(documents: &[String], query: &str) -> Vec<usize> {
    if documents.is_empty() {
        return Vec::new();
    }
    let corpus: Vec<&str> = documents.iter().map(String::as_str).collect();
    let embedder: Embedder<u32, Words> =
        EmbedderBuilder::with_tokenizer_and_fit_to_corpus(Words::new(), &corpus).build();
    let mut scorer = Scorer::<usize>::new();
    for (id, text) in corpus.iter().enumerate() {
        scorer.upsert(&id, embedder.embed(text));
    }
    let mut found = scorer.matches(&embedder.embed(query));
    found.sort_by(|a, b| b.score.total_cmp(&a.score).then(a.id.cmp(&b.id)));
    found.into_iter().map(|hit| hit.id).collect()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    documents: Vec<String>,
    query: String,
}

/// `tool_search`: ranks each tool's search text against a query and
/// finishes with the JSON array of the matching indices, best first.
pub(crate) fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    let Config { documents, query } = parse_config(config)?;
    Ok(Box::new(Search {
        documents,
        query,
        finished: false,
    }))
}

struct Search {
    documents: Vec<String>,
    query: String,
    finished: bool,
}

impl Stream for Search {
    fn feed(&mut self, _input: &[u8], _out: &mut Vec<u8>) -> Result<(), StreamError> {
        Ok(())
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if std::mem::replace(&mut self.finished, true) {
            return Ok(());
        }
        let ranked = rank(&self.documents, &self.query);
        out.extend(serde_json::to_vec(&ranked).map_err(|err| StreamError::new(err.to_string()))?);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bm25::{DefaultTokenizer, Language};

    const TEXTS: [&str; 6] = [
        "mcp__calendar___create_event _create_event createEvent codex-apps Create event \
         Create a calendar event. Calendar Plan events. Calendar plugin attendees start_time",
        "mcp__langfuse__listObservations listObservations listObservations langfuse List \
         observations with filters, newest first. fromStartTime level limit toStartTime",
        "mcp__langfuse__getObservation getObservation getObservation langfuse Get one \
         observation by its id. observationId",
        "mcp__langfuse__createAnnotationQueueItem createAnnotationQueueItem \
         createAnnotationQueueItem langfuse Add an item to an annotation queue. objectId queueId",
        "list_items list items List the items in a list. The list's id. list_id",
        "Don't stop: e.g. 1,000 items, OAuth tokens and the user's tracesByID",
    ];

    fn codex(documents: &[&str], query: &str) -> Vec<usize> {
        let embedder: Embedder =
            EmbedderBuilder::with_fit_to_corpus(Language::English, documents).build();
        let mut scorer = Scorer::<usize>::new();
        for (id, text) in documents.iter().enumerate() {
            scorer.upsert(&id, embedder.embed(text));
        }
        let mut found = scorer.matches(&embedder.embed(query));
        found.sort_by(|a, b| b.score.total_cmp(&a.score).then(a.id.cmp(&b.id)));
        found.into_iter().map(|hit| hit.id).collect()
    }

    #[test]
    fn reads_words_as_codex_does() {
        let codex = DefaultTokenizer::new(Language::English);
        for text in TEXTS {
            assert_eq!(Words::new().tokenize(text), codex.tokenize(text), "{text}");
        }
        assert_eq!(
            Words::new().tokenize("listObservations list_items Observations"),
            ["listobserv", "list_item", "observ"]
        );
    }

    #[test]
    fn ranks_as_codex_does() {
        let documents: Vec<String> = TEXTS.iter().map(|text| text.to_string()).collect();
        for query in [
            "list observations",
            "create calendar event",
            "add to an annotation queue",
            "items",
            "observation id",
            "oauth",
            "list list",
        ] {
            assert_eq!(rank(&documents, query), codex(&TEXTS, query), "{query}");
        }
        assert_eq!(rank(&documents, "list observations"), [1, 4, 2]);
    }

    #[test]
    fn answers_nothing_without_a_matching_word() {
        let documents = vec!["alpha".to_string(), "beta".to_string()];
        assert!(rank(&documents, "gamma").is_empty());
        assert!(rank(&documents, "the").is_empty());
        assert!(rank(&[], "alpha").is_empty());
    }

    #[test]
    fn keeps_document_order_between_equal_scores() {
        let documents = vec!["beta alpha".to_string(), "alpha beta".to_string()];
        assert_eq!(rank(&documents, "alpha"), [0, 1]);
    }

    #[test]
    fn finishes_with_the_ranked_indices() {
        let mut stream = open(br#"{"documents": ["alpha", "beta alpha"], "query": "beta"}"#)
            .unwrap_or_else(|err| panic!("{}", err.message));
        let mut out = Vec::new();
        stream
            .finish(&mut out)
            .unwrap_or_else(|err| panic!("{}", err.message));
        assert_eq!(out, b"[1]");
        out.clear();
        stream
            .finish(&mut out)
            .unwrap_or_else(|err| panic!("{}", err.message));
        assert!(out.is_empty());
    }
}
