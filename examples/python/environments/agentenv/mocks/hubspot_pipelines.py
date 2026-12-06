# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import hashlib

# Where each kind of id the benchmark's HubSpot server mints falls: its
# lowest value and how many there are.
MINT_RANGES = {
    "object": (100_000_000_000, 900_000_000_000),
    "owner": (100_000_000, 900_000_000),
    "user": (100_000_000, 900_000_000),
    "pipeline": (10_000_000, 90_000_000),
    "stage": (10_000_000, 90_000_000),
}
# HubSpot's deal stages: key, label, probability.
DEAL_STAGES = (
    ("appointmentscheduled", "Appointment Scheduled", "0.2"),
    ("qualifiedtobuy", "Qualified To Buy", "0.4"),
    ("presentationscheduled", "Presentation Scheduled", "0.6"),
    ("decisionmakerboughtin", "Decision Maker Bought-In", "0.8"),
    ("contractsent", "Contract Sent", "0.9"),
    ("closedwon", "Closed Won", "1.0"),
    ("closedlost", "Closed Lost", "0.0"),
)
# Its ticket stages: key, label, state.
TICKET_STAGES = (
    ("new", "New", "OPEN"),
    ("waiting_on_contact", "Waiting on contact", "OPEN"),
    ("waiting_on_us", "Waiting on us", "OPEN"),
    ("closed", "Closed", "CLOSED"),
)
# The pipelines the benchmark's server seeds: each type's own first, with
# stage keys for IDs, then the company's, with minted IDs.
DEFAULT_PIPELINES = {
    "deals": ("default", "Leasing"),
    "tickets": ("0", "Support Pipeline"),
}
COMPANY_PIPELINES = {
    "deals": ("Renewals",),
    "tickets": ("Leasing Services", "Owner Relations", "Resident Services"),
}
# A ticket's status, as the company's data has it, as a stage key.
TICKET_STATUS = {
    "OPEN": "new",
    "WAITING": "waiting_on_contact",
    "CLOSED": "closed",
}


def mint(kind: str, key: str) -> int:
    """The id the benchmark's HubSpot server mints for a key: blake2b of
    it folded into the kind's range.

    Args:
        kind (str): ``object``, ``owner``, ``user``, ``pipeline`` or
            ``stage``.
        key (str): the key, such as ``object:deal_f62``.
    """
    low, span = MINT_RANGES[kind]
    digest = hashlib.blake2b(key.encode(), digest_size=8).digest()
    return low + int.from_bytes(digest, "big") % span


def stages(kind: str, label: str, minted: bool) -> list[dict]:
    """A pipeline's stages: ``{"id", "key", "label", "metadata"}``.

    Args:
        kind (str): ``deals`` or ``tickets``.
        label (str): the pipeline's label.
        minted (bool): whether its stage IDs are minted, as the company's
            pipelines' are.
    """
    out = []
    for index, (key, text, extra) in enumerate(
        DEAL_STAGES if kind == "deals" else TICKET_STAGES
    ):
        if minted:
            stage_id = str(mint("stage", f"stage:{kind}:{label}:{key}"))
        else:
            stage_id = key if kind == "deals" else str(index + 1)
        if kind == "deals":
            closed = key in ("closedwon", "closedlost")
            metadata = {"isClosed": str(closed).lower(), "probability": extra}
        else:
            metadata = {"ticketState": extra}
        out.append(
            {"id": stage_id, "key": key, "label": text, "metadata": metadata}
        )
    return out


def pipelines(kind: str) -> list[dict]:
    """The pipelines of one type: ``{"id", "label", "stages"}``.

    Args:
        kind (str): ``deals`` or ``tickets``.
    """
    first_id, first_label = DEFAULT_PIPELINES[kind]
    out = [
        {
            "id": first_id,
            "label": first_label,
            "stages": stages(kind, first_label, False),
        }
    ]
    for label in COMPANY_PIPELINES[kind]:
        pipeline_id = str(mint("pipeline", f"pipeline:{kind}:{label}"))
        out.append(
            {
                "id": pipeline_id,
                "label": label,
                "stages": stages(kind, label, True),
            }
        )
    return out


def placed(
    kind: str, label: str | None, key: str | None
) -> tuple[str, str | None]:
    """The pipeline and stage IDs a record's pipeline label and stage key
    name, as the benchmark's server places them: an unknown label gets a
    minted pipeline ID, an unknown key is kept as it is.

    Args:
        kind (str): ``deals`` or ``tickets``.
        label (str | None): the pipeline's label, None for the type's own.
        key (str | None): the stage's key, None for no stage.
    """
    found = next((p for p in pipelines(kind) if p["label"] == label), None)
    if label is None:
        found = pipelines(kind)[0]
    pipeline_id = (
        found["id"]
        if found
        else str(mint("pipeline", f"pipeline:{kind}:{label}"))
    )
    if key is None:
        return pipeline_id, None
    stage = next(
        (s for s in (found or {}).get("stages", []) if s["key"] == key), None
    )
    return pipeline_id, stage["id"] if stage else key


def deal_flags(key: str | None) -> dict[str, str]:
    """The closed flags and probability a deal's stage gives it.

    Args:
        key (str | None): the stage's key.
    """
    won, lost = key == "closedwon", key == "closedlost"
    flags = {
        "hs_is_closed": str(won or lost).lower(),
        "hs_is_closed_won": str(won).lower(),
        "hs_is_closed_lost": str(lost).lower(),
    }
    probability = next((p for k, _, p in DEAL_STAGES if k == key), None)
    if probability is not None:
        flags["hs_deal_stage_probability"] = probability
    return flags


def settings(stamp: str) -> list[dict]:
    """The pipelines as Mirage's HubSpot mock loads them.

    Args:
        stamp (str): when they were made.
    """
    out = []
    for kind in ("deals", "tickets"):
        for order, pipeline in enumerate(pipelines(kind)):
            made = {"createdAt": stamp, "updatedAt": stamp, "archived": False}
            data = {
                "id": pipeline["id"],
                "label": pipeline["label"],
                "displayOrder": order,
                **made,
                "stages": [
                    {
                        "id": s["id"],
                        "label": s["label"],
                        "displayOrder": n,
                        "metadata": s["metadata"],
                        **made,
                    }
                    for n, s in enumerate(pipeline["stages"])
                ],
            }
            out.append(
                {
                    "kind": f"pipelines/{kind}",
                    "id": pipeline["id"],
                    "data": data,
                }
            )
    return out
