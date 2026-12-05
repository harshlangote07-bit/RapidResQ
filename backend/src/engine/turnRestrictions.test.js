// Run with:  node --test turnRestrictions.test.js
//
// Uses only node:test / node:assert, so no extra dev dependencies.
// Scenario numbers in the test names match section 14 of the requirements.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
    buildTurnRestrictions,
    parseOsmFile,
    UNSUPPORTED_REASON_KEYS
} from "./osmParser.js";

import { findRoute } from "./aStarRouter.js";

// ------------------------------------------
// Helpers
// ------------------------------------------

// Builds the same per-segment directed edges that parseOsmFile creates:
// 'both' -> forward + reverse, 'forward' -> refs[i] -> refs[i+1],
// 'reverse' -> refs[i+1] -> refs[i].
function makeGraph(wayDefinitions, extraNodes = []) {
    const ways = new Map();
    const nodes = new Set(extraNodes);

    for (const [wayId, definition] of Object.entries(wayDefinitions)) {
        const direction = definition.oneway ?? "both";
        const directions =
            direction === "both" ? ["forward", "reverse"] : [direction];

        const edges = [];

        for (let i = 0; i < definition.refs.length - 1; i++) {
            const first = definition.refs[i];
            const second = definition.refs[i + 1];

            nodes.add(first);
            nodes.add(second);

            for (const travel of directions) {
                const forward = travel === "forward";

                edges.push({
                    edgeId: `osm-${wayId}-${i}-${travel}`,
                    fromNode: forward ? first : second,
                    toNode: forward ? second : first,
                    segmentIndex: i,
                    direction: travel
                });
            }
        }

        ways.set(wayId, { refs: definition.refs, edges });
    }

    return {
        getWay: id => ways.get(String(id)),
        hasNode: id => nodes.has(String(id))
    };
}

// A line of two-way roads:  n1 -W1- n2 -W2- n3 -W3- n4 ... n8, plus an
// isolated road W8.
function lineWorld(overrides = {}) {
    const definitions = {
        W1: { refs: ["n1", "n2"] },
        W2: { refs: ["n2", "n3"] },
        W3: { refs: ["n3", "n4"] },
        W4: { refs: ["n4", "n5"] },
        W5: { refs: ["n5", "n6"] },
        W6: { refs: ["n6", "n7"] },
        W7: { refs: ["n7", "n8"] },
        W8: { refs: ["z1", "z2"] },
        ...overrides
    };

    return makeGraph(definitions);
}

const from = ref => ({ type: "way", ref, role: "from" });
const to = ref => ({ type: "way", ref, role: "to" });
const viaWay = ref => ({ type: "way", ref, role: "via" });
const viaNode = ref => ({ type: "node", ref, role: "via" });

let relationCounter = 0;

function relation(restriction, members, extraTags = {}) {
    relationCounter++;

    const tags = { type: "restriction", ...extraTags };

    if (restriction !== null) tags.restriction = restriction;

    return { id: `r${relationCounter}`, tags, members };
}

function run(relations, graph = lineWorld(), options) {
    return buildTurnRestrictions(relations, graph, options);
}

function assertSupported(result, index = 0) {
    assert.equal(result.unsupported, 0, JSON.stringify(
        result.unsupportedRelationDetails, null, 2
    ));
    assert.ok(result.normalizedRestrictions.length > index);

    return result.normalizedRestrictions[index];
}

function assertUnsupported(result, reason) {
    assert.equal(result.normalizedRestrictions.length, 0);
    assert.equal(result.unsupportedRelationDetails.length, 1);
    assert.equal(result.unsupportedRelationDetails[0].reason, reason);
    assert.equal(result.statistics.unsupportedRestrictions, 1);
    assert.equal(result.statistics.supportedRestrictions, 0);
    assert.equal(result.unsupportedReasons[reason], 1);

    return result.unsupportedRelationDetails[0];
}

// ------------------------------------------
// Basic cases
// ------------------------------------------

test("1. via node + no_* restriction", () => {
    const result = run([
        relation("no_left_turn", [from("W1"), viaNode("n2"), to("W2")])
    ]);

    const r = assertSupported(result);

    assert.equal(r.restrictionKind, "NO");
    assert.equal(r.restriction, "no_left_turn");
    assert.equal(r.viaShape, "viaNode");
    assert.equal(r.fromWayId, "W1");
    assert.equal(r.toWayId, "W2");
    assert.deepEqual(r.via, [{ type: "node", ref: "n2" }]);
    assert.deepEqual(r.wayChain, ["W1", "W2"]);
    assert.deepEqual(r.junctionNodeIds, ["n2"]);
    assert.equal(r.validationStatus, "VALID");
    assert.equal(r.supportStatus, "SUPPORTED");
    assert.equal(result.statistics.viaNodeRestrictions, 1);
});

test("2. via node + only_* restriction", () => {
    const r = assertSupported(run([
        relation("only_straight_on", [from("W1"), viaNode("n2"), to("W2")])
    ]));

    assert.equal(r.restrictionKind, "ONLY");
    assert.equal(r.viaShape, "viaNode");
});

test("3. via way + no_* restriction", () => {
    const r = assertSupported(run([
        relation("no_u_turn", [from("W1"), viaWay("W2"), to("W3")])
    ]));

    assert.equal(r.restrictionKind, "NO");
    assert.equal(r.viaShape, "singleViaWay");
    assert.deepEqual(r.via, [{ type: "way", ref: "W2" }]);
    assert.deepEqual(r.wayChain, ["W1", "W2", "W3"]);
    assert.deepEqual(r.junctionNodeIds, ["n2", "n3"]);
});

test("4. via way + only_* restriction", () => {
    const r = assertSupported(run([
        relation("only_left_turn", [from("W1"), viaWay("W2"), to("W3")])
    ]));

    assert.equal(r.restrictionKind, "ONLY");
    assert.equal(r.viaShape, "singleViaWay");
});

test("5. two consecutive via ways preserve the whole sequence", () => {
    const r = assertSupported(run([
        relation("no_straight_on", [
            from("W1"), viaWay("W2"), viaWay("W3"), to("W4")
        ])
    ]));

    assert.equal(r.viaShape, "multipleVia");
    assert.deepEqual(r.wayChain, ["W1", "W2", "W3", "W4"]);
    assert.deepEqual(r.junctionNodeIds, ["n2", "n3", "n4"]);
    assert.deepEqual(r.via.map(v => v.ref), ["W2", "W3"]);
});

test("6. three consecutive via ways", () => {
    const r = assertSupported(run([
        relation("no_left_turn", [
            from("W1"), viaWay("W2"), viaWay("W3"), viaWay("W4"), to("W5")
        ])
    ]));

    assert.deepEqual(r.wayChain, ["W1", "W2", "W3", "W4", "W5"]);
    assert.equal(r.junctionNodeIds.length, 4);
});

test("7. longer sequence of via ways (no hard-coded limit)", () => {
    const r = assertSupported(run([
        relation("only_straight_on", [
            from("W1"),
            viaWay("W2"), viaWay("W3"), viaWay("W4"), viaWay("W5"),
            viaWay("W6"),
            to("W7")
        ])
    ]));

    assert.equal(r.via.length, 5);
    assert.deepEqual(
        r.junctionNodeIds,
        ["n2", "n3", "n4", "n5", "n6", "n7"]
    );
});

test("via member order is preserved, never sorted", () => {
    // Listed out of path order: must NOT be silently re-sorted.
    const result = run([
        relation("no_left_turn", [
            from("W1"), viaWay("W3"), viaWay("W2"), to("W4")
        ])
    ]);

    assertUnsupported(result, "disconnectedWaySequence");
});

test("2-5 relation ID example from the requirements", () => {
    const graph = makeGraph({
        "1110178942": { refs: ["a", "b"] },
        "1110178940": { refs: ["b", "c"] },
        "1148194090": { refs: ["c", "d"] }
    });

    const r = assertSupported(run([{
        id: "15515601",
        tags: { type: "restriction", restriction: "no_u_turn" },
        members: [
            from("1110178942"), viaWay("1110178940"), to("1148194090")
        ]
    }], graph));

    assert.equal(r.relationId, "15515601");
    assert.deepEqual(
        r.wayChain,
        ["1110178942", "1110178940", "1148194090"]
    );
});

// ------------------------------------------
// Mixed sequences
// ------------------------------------------

test("8. from way -> via node -> via way -> to way", () => {
    const r = assertSupported(run([
        relation("no_left_turn", [
            from("W1"), viaNode("n2"), viaWay("W2"), to("W3")
        ])
    ]));

    assert.equal(r.viaShape, "mixedVia");
    assert.deepEqual(
        r.via,
        [{ type: "node", ref: "n2" }, { type: "way", ref: "W2" }]
    );
    assert.deepEqual(r.wayChain, ["W1", "W2", "W3"]);
    assert.deepEqual(r.junctionNodeIds, ["n2", "n3"]);
});

test("9. from way -> via way -> via node -> to way", () => {
    const r = assertSupported(run([
        relation("no_left_turn", [
            from("W1"), viaWay("W2"), viaNode("n3"), to("W3")
        ])
    ]));

    assert.equal(r.viaShape, "mixedVia");
    assert.deepEqual(r.junctionNodeIds, ["n2", "n3"]);
});

test("9b. node, way, node (Example E) is fully preserved", () => {
    const r = assertSupported(run([
        relation("no_left_turn", [
            from("W1"), viaNode("n2"), viaWay("W2"), viaNode("n3"), to("W3")
        ])
    ]));

    assert.equal(r.viaShape, "mixedVia");
    assert.equal(r.via.length, 3);
    assert.deepEqual(r.junctionNodeIds, ["n2", "n3"]);
});

test("10. multiple via nodes with no way between are rejected as ambiguous", () => {
    const result = run([
        relation("no_left_turn", [
            from("W1"), viaNode("n2"), viaNode("n3"), to("W3")
        ])
    ]);

    const detail = assertUnsupported(result, "ambiguousSequence");

    assert.deepEqual(detail.details.nodeIds, ["n2", "n3"]);
    assert.equal(result.statistics.viaShapes.unsupported.multipleVia, 1);
});

// ------------------------------------------
// Direction and connectivity
// ------------------------------------------

test("11. connected ways with valid direction", () => {
    const graph = lineWorld({
        W1: { refs: ["n1", "n2"], oneway: "forward" },
        W2: { refs: ["n2", "n3"], oneway: "forward" },
        W3: { refs: ["n3", "n4"], oneway: "forward" }
    });

    const r = assertSupported(run([
        relation("no_left_turn", [from("W1"), viaWay("W2"), to("W3")])
    ], graph));

    assert.deepEqual(r.junctionNodeIds, ["n2", "n3"]);
});

test("12. ways share a node but directed traversal is impossible", () => {
    // W1 is one-way n2 -> n1: it can never ARRIVE at n2.
    const graph = lineWorld({
        W1: { refs: ["n1", "n2"], oneway: "reverse" }
    });

    const detail = assertUnsupported(run([
        relation("no_left_turn", [from("W1"), viaNode("n2"), to("W2")])
    ], graph), "directionMismatch");

    assert.deepEqual(detail.details.sharedNodeIds, ["n2"]);
    assert.equal(detail.details.incomingWayCanArriveAtSharedNode, false);
    assert.equal(detail.details.outgoingWayCanLeaveFromSharedNode, true);
});

test("13. via way is one-way in the opposite direction", () => {
    // W2 only runs n3 -> n2, but the sequence needs n2 -> n3.
    const graph = lineWorld({
        W2: { refs: ["n2", "n3"], oneway: "reverse" }
    });

    const detail = assertUnsupported(run([
        relation("no_u_turn", [from("W1"), viaWay("W2"), to("W3")])
    ], graph), "directionMismatch");

    assert.equal(detail.details.junctionIndex, 0);
    assert.equal(detail.details.outgoingWayCanLeaveFromSharedNode, false);
});

test("13b. via way entered after the junction where it must be left", () => {
    // W2 is one-way a -> b -> c -> d. W1 joins at c, W3 joins at b, so the
    // via way would have to be driven c -> b, against its direction.
    const graph = makeGraph({
        W1: { refs: ["p", "c"] },
        W2: { refs: ["a", "b", "c", "d"], oneway: "forward" },
        W3: { refs: ["b", "q"] }
    });

    const detail = assertUnsupported(run([
        relation("no_left_turn", [from("W1"), viaWay("W2"), to("W3")])
    ], graph), "directionMismatch");

    assert.equal(detail.details.viaWayId, "W2");
    assert.deepEqual(detail.details.entryJunctionCandidates, ["c"]);
    assert.deepEqual(detail.details.exitJunctionCandidates, ["b"]);
});

test("13c. via way entered and left at the same node is not a traversal", () => {
    const graph = makeGraph({
        W1: { refs: ["p", "b"] },
        W2: { refs: ["a", "b", "c"] },
        W3: { refs: ["b", "q"] }
    });

    assertUnsupported(run([
        relation("no_left_turn", [from("W1"), viaWay("W2"), to("W3")])
    ], graph), "directionMismatch");
});

test("14. from way cannot enter the first via member", () => {
    const graph = lineWorld({
        W1: { refs: ["n1", "n2"], oneway: "reverse" }
    });

    const detail = assertUnsupported(run([
        relation("no_left_turn", [from("W1"), viaWay("W2"), to("W3")])
    ], graph), "directionMismatch");

    assert.equal(detail.details.junctionIndex, 0);
    assert.equal(detail.details.incomingWayCanArriveAtSharedNode, false);
});

test("15. final via way cannot connect to the to way", () => {
    const graph = lineWorld({
        W3: { refs: ["n3", "n4"], oneway: "reverse" }
    });

    const detail = assertUnsupported(run([
        relation("no_left_turn", [from("W1"), viaWay("W2"), to("W3")])
    ], graph), "directionMismatch");

    assert.equal(detail.details.junctionIndex, 1);
    assert.equal(detail.details.fromWayId, "W2");
    assert.equal(detail.details.toWayId, "W3");
});

test("16. referenced way is missing", () => {
    const result = run([
        relation("no_left_turn", [from("W1"), viaWay("W99"), to("W3")])
    ]);

    const detail = assertUnsupported(result, "missingReferencedWay");

    assert.deepEqual(detail.details.missingWays, [{
        wayId: "W99",
        role: "via",
        sequencePosition: 1
    }]);
});

test("16b. way present in OSM but not a vehicle road is missing", () => {
    // Not in the graph context at all, exactly as a footway would be.
    const result = run([
        relation("no_left_turn", [from("footway-1"), viaNode("n2"), to("W2")])
    ]);

    assertUnsupported(result, "missingReferencedWay");
});

test("17. referenced node is missing", () => {
    const detail = assertUnsupported(run([
        relation("no_left_turn", [from("W1"), viaNode("nX"), to("W2")])
    ]), "missingReferencedNode");

    assert.equal(detail.details.missingNodes[0].nodeId, "nX");
});

test("18. consecutive ways are disconnected", () => {
    const detail = assertUnsupported(run([
        relation("no_left_turn", [from("W1"), viaWay("W8"), to("W3")])
    ]), "disconnectedWaySequence");

    assert.equal(detail.details.fromWayId, "W1");
    assert.equal(detail.details.toWayId, "W8");
});

test("18b. via node that is not on the from way is disconnected", () => {
    const detail = assertUnsupported(run([
        relation("no_left_turn", [from("W1"), viaNode("n3"), to("W3")])
    ]), "disconnectedWaySequence");

    assert.deepEqual(detail.details.wayIdsLackingNode, ["W1"]);
});

test("18c. way with no usable edges reports missing connectivity info", () => {
    const graph = {
        getWay: id =>
            id === "W2"
                ? { refs: ["n2", "n3"], edges: [] }
                : lineWorld().getWay(id),
        hasNode: () => true
    };

    assertUnsupported(run([
        relation("no_left_turn", [from("W1"), viaWay("W2"), to("W3")])
    ], graph), "missingGraphConnectivityInfo");
});

test("18d. no graph context: nothing is ever marked supported", () => {
    const result = buildTurnRestrictions([
        relation("no_left_turn", [from("W1"), viaNode("n2"), to("W2")])
    ]);

    assertUnsupported(result, "missingGraphConnectivityInfo");
});

test("18e. genuinely ambiguous junction chain is rejected", () => {
    // Three parallel two-way ways between a and b: the via way could be
    // entered at a and left at b, or entered at b and left at a.
    const graph = makeGraph({
        W1: { refs: ["a", "b"] },
        W2: { refs: ["a", "b"] },
        W3: { refs: ["a", "b"] }
    });

    const detail = assertUnsupported(run([
        relation("no_left_turn", [from("W1"), viaWay("W2"), to("W3")])
    ], graph), "ambiguousSequence");

    assert.equal(detail.details.junctionChains.length, 2);
});

// ------------------------------------------
// Structural errors
// ------------------------------------------

test("19. missing restriction tag", () => {
    assertUnsupported(run([
        relation(null, [from("W1"), viaNode("n2"), to("W2")])
    ]), "missingRestrictionTag");
});

test("20. missing from member", () => {
    assertUnsupported(run([
        relation("no_left_turn", [viaNode("n2"), to("W2")])
    ]), "missingFromMember");
});

test("21. multiple from members are not resolved arbitrarily", () => {
    const detail = assertUnsupported(run([
        relation("no_left_turn", [
            from("W1"), from("W2"), viaNode("n2"), to("W3")
        ])
    ]), "multipleFromMembers");

    assert.deepEqual(detail.details.fromRefs, ["W1", "W2"]);
});

test("22. missing to member", () => {
    assertUnsupported(run([
        relation("no_left_turn", [from("W1"), viaNode("n2")])
    ]), "missingToMember");
});

test("23. multiple to members are not resolved arbitrarily", () => {
    const detail = assertUnsupported(run([
        relation("no_left_turn", [
            from("W1"), viaNode("n2"), to("W2"), to("W3")
        ])
    ]), "multipleToMembers");

    assert.deepEqual(detail.details.toRefs, ["W2", "W3"]);
});

test("24. missing via member", () => {
    assertUnsupported(run([
        relation("no_left_turn", [from("W1"), to("W2")])
    ]), "missingViaMember");
});

test("25. invalid from / to member type", () => {
    assertUnsupported(run([
        relation("no_left_turn", [
            { type: "node", ref: "n1", role: "from" },
            viaNode("n2"),
            to("W2")
        ])
    ]), "invalidFromMemberType");

    assertUnsupported(run([
        relation("no_left_turn", [
            from("W1"),
            viaNode("n2"),
            { type: "relation", ref: "R9", role: "to" }
        ])
    ]), "invalidToMemberType");
});

test("26. unsupported via member type", () => {
    const detail = assertUnsupported(run([
        relation("no_left_turn", [
            from("W1"),
            { type: "relation", ref: "R9", role: "via" },
            to("W2")
        ])
    ]), "unsupportedViaType");

    assert.equal(detail.details.unsupportedViaMembers[0].type, "relation");
});

test("27. unknown restriction value is preserved, not silently accepted", () => {
    const result = run([
        relation("no_teleport", [from("W1"), viaNode("n2"), to("W2")])
    ]);

    const detail = assertUnsupported(result, "unsupportedRestrictionValue");

    assert.equal(detail.details.value, "no_teleport");
    assert.equal(detail.tags.restriction, "no_teleport");
    assert.equal(result.statistics.unsupportedByValue.no_teleport, 1);
});

test("27b. new restriction values can be added without editing the function", () => {
    const types = new Map([["no_teleport", "NO"]]);

    const r = assertSupported(run([
        relation("no_teleport", [from("W1"), viaNode("n2"), to("W2")])
    ], lineWorld(), { restrictionTypes: types }));

    assert.equal(r.restrictionKind, "NO");
});

test("28. ambiguous member sequence", () => {
    assertUnsupported(run([
        relation("no_left_turn", [
            from("W1"), viaNode("n2"), viaNode("n2"), to("W2")
        ])
    ]), "ambiguousSequence");
});

// ------------------------------------------
// Conditional and exception cases
// ------------------------------------------

test("29. except tag is preserved and not interpreted", () => {
    const r = assertSupported(run([
        relation(
            "no_left_turn",
            [from("W1"), viaNode("n2"), to("W2")],
            { except: "psv;emergency" }
        )
    ]));

    assert.equal(r.except, "psv;emergency");
    assert.deepEqual(r.exceptList, ["psv", "emergency"]);
    assert.equal(r.supportStatus, "SUPPORTED");
    assert.equal(r.requiresConditionalEvaluation, false);
    assert.equal(r.tags.except, "psv;emergency");
});

test("30. conditional restriction is never reported as fully enforced", () => {
    // Only a conditional tag: there is no unconditional value to enforce.
    const result = run([
        relation(
            null,
            [from("W1"), viaNode("n2"), to("W2")],
            { "restriction:conditional": "no_left_turn @ (Mo-Fr 07:00-09:00)" }
        )
    ]);

    const detail = assertUnsupported(
        result,
        "conditionalRestrictionNotSupported"
    );

    assert.equal(
        detail.details.conditionalTags["restriction:conditional"],
        "no_left_turn @ (Mo-Fr 07:00-09:00)"
    );
    assert.equal(result.statistics.requiringConditionalEvaluation, 1);
    assert.equal(result.statistics.conditionalUnsupported, 1);
});

test("30b. unconditional + conditional tags: flagged as needing evaluation", () => {
    const result = run([
        relation(
            "no_u_turn",
            [from("W1"), viaNode("n2"), to("W2")],
            { "restriction:conditional": "no_u_turn @ (Mo-Fr 07:00-09:00)" }
        )
    ]);

    const r = assertSupported(result);

    assert.equal(r.supportStatus, "REQUIRES_CONDITIONAL_EVALUATION");
    assert.equal(r.validationStatus, "VALID");
    assert.equal(r.requiresConditionalEvaluation, true);
    assert.equal(
        r.conditional["restriction:conditional"],
        "no_u_turn @ (Mo-Fr 07:00-09:00)"
    );
    assert.equal(result.statistics.requiringConditionalEvaluation, 1);
    assert.equal(result.statistics.conditionalSupported, 1);
});


test("conditional via-node restriction is excluded from legacy A* list", () => {
    const result = run([
        relation(
            "no_u_turn",
            [from("W1"), viaNode("n2"), to("W2")],
            {
                "restriction:conditional":
                    "no_u_turn @ (Mo-Fr 07:00-09:00)"
            }
        )
    ]);

    assert.equal(result.normalizedRestrictions.length, 1);
    assert.equal(result.restrictions.length, 0);

    const normalized = result.normalizedRestrictions[0];

    assert.equal(
        normalized.supportStatus,
        "REQUIRES_CONDITIONAL_EVALUATION"
    );
    assert.equal(normalized.requiresConditionalEvaluation, true);
});


test("repeated node IDs preserve the actual directed segment sequence", () => {
    const graph = makeGraph({
        W1: { refs: ["a", "b"], oneway: "forward" },
        W2: { refs: ["b", "c", "b", "d"], oneway: "forward" },
        W3: { refs: ["d", "e"], oneway: "forward" }
    });

    const result = run([
        relation("no_straight_on", [
            from("W1"), viaWay("W2"), to("W3")
        ])
    ], graph);

    const normalized = assertSupported(result);

    assert.deepEqual(normalized.wayChain, ["W1", "W2", "W3"]);
    assert.deepEqual(normalized.junctionNodeIds, ["b", "d"]);
});


test("incorrect segment metadata is rejected", () => {
    const graph = makeGraph({
        W1: { refs: ["a", "b"] },
        W2: { refs: ["b", "c"] },
        W3: { refs: ["c", "d"] }
    });

    const way = graph.getWay("W2");

    // Deliberately corrupt the first edge's segment index.
    way.edges[0].segmentIndex = 99;

    const result = run([
        relation("no_straight_on", [
            from("W1"), viaWay("W2"), to("W3")
        ])
    ], graph);

    assert.equal(result.normalizedRestrictions.length, 0);
    assert.equal(result.unsupported, 1);
});


test("31. both except and conditional tags are preserved", () => {
    const r = assertSupported(run([
        relation(
            "only_straight_on",
            [from("W1"), viaWay("W2"), to("W3")],
            {
                except: "bus",
                "restriction:conditional": "only_straight_on @ (22:00-06:00)"
            }
        )
    ]));

    assert.equal(r.except, "bus");
    assert.deepEqual(r.exceptList, ["bus"]);
    assert.equal(r.supportStatus, "REQUIRES_CONDITIONAL_EVALUATION");
    assert.ok(r.conditional["restriction:conditional"]);
});

// ------------------------------------------
// Preservation, statistics, performance
// ------------------------------------------

test("unsupported relations keep id, tags, members and original order", () => {
    const members = [
        from("W1"), viaWay("W99"), viaNode("n2"), to("W3")
    ];

    const result = run([
        relation("no_left_turn", members, { name: "keep me" })
    ]);

    const detail = result.unsupportedRelationDetails[0];

    assert.equal(detail.tags.name, "keep me");
    assert.deepEqual(detail.members, members);
    assert.ok(detail.relationId);
    assert.ok(detail.reason);
});

test("statistics are internally consistent over a mixed batch", () => {
    const relations = [
        relation("no_left_turn", [from("W1"), viaNode("n2"), to("W2")]),
        relation("only_left_turn", [from("W1"), viaWay("W2"), to("W3")]),
        relation("no_u_turn", [
            from("W1"), viaWay("W2"), viaWay("W3"), to("W4")
        ]),
        relation("no_u_turn", [
            from("W1"), viaNode("n2"), viaWay("W2"), to("W3")
        ]),
        relation("no_left_turn", [from("W1"), viaWay("W8"), to("W3")]),
        relation("no_teleport", [from("W1"), viaNode("n2"), to("W2")]),
        relation(null, [from("W1"), viaNode("n2"), to("W2")]),
        relation("no_left_turn", [viaNode("n2"), to("W2")]),
        relation("no_u_turn", [from("W1"), viaNode("n2"), to("W2")], {
            "restriction:conditional": "no_u_turn @ (Mo-Fr)"
        })
    ];

    const { statistics: s, unsupportedReasons } = run(relations);

    assert.equal(s.totalRestrictionRelations, relations.length);
    assert.equal(
        s.supportedRestrictions + s.unsupportedRestrictions,
        s.totalRestrictionRelations
    );

    assert.equal(
        s.viaNodeRestrictions +
        s.singleViaWayRestrictions +
        s.multipleViaRestrictions +
        s.mixedViaRestrictions,
        s.supportedRestrictions
    );

    assert.equal(
        Object.values(s.viaShapes.supported)
            .reduce((a, b) => a + b, 0) +
        Object.values(s.viaShapes.unsupported)
            .reduce((a, b) => a + b, 0),
        s.totalRestrictionRelations
    );

    assert.equal(
        Object.values(unsupportedReasons).reduce((a, b) => a + b, 0),
        s.unsupportedRestrictions
    );

    assert.equal(
        Object.values(s.supportedByKind).reduce((a, b) => a + b, 0),
        s.supportedRestrictions
    );

    assert.equal(
        Object.values(s.supportedByValue).reduce((a, b) => a + b, 0),
        s.supportedRestrictions
    );

    assert.equal(
        Object.values(s.unsupportedByValue).reduce((a, b) => a + b, 0),
        s.unsupportedRestrictions
    );

    assert.deepEqual(
        Object.keys(unsupportedReasons).sort(),
        [...UNSUPPORTED_REASON_KEYS].sort()
    );

    assert.equal(s.viaNodeRestrictions, 2);
    assert.equal(s.singleViaWayRestrictions, 1);
    assert.equal(s.multipleViaRestrictions, 1);
    assert.equal(s.mixedViaRestrictions, 1);
    assert.equal(s.requiringConditionalEvaluation, 1);
});

test("a relation is never counted as both supported and unsupported", () => {
    const relations = [
        relation("no_left_turn", [from("W1"), viaNode("n2"), to("W2")]),
        relation("no_left_turn", [from("W1"), viaWay("W8"), to("W3")])
    ];

    const result = run(relations);

    const supportedIds = new Set(
        result.normalizedRestrictions.map(r => r.relationId)
    );

    for (const detail of result.unsupportedRelationDetails) {
        assert.equal(supportedIds.has(detail.relationId), false);
    }

    assert.equal(
        supportedIds.size + result.unsupportedRelationDetails.length,
        relations.length
    );
});

test("does not scan the whole graph per restriction", () => {
    // 100k ways exist, but getWay is only ever asked about referenced ways.
    const asked = new Set();
    const base = lineWorld();

    const graph = {
        getWay: id => {
            asked.add(String(id));
            return base.getWay(id);
        },
        hasNode: id => base.hasNode(id)
    };

    const relations = [];

    for (let i = 0; i < 2000; i++) {
        relations.push(
            relation("no_left_turn", [from("W1"), viaWay("W2"), to("W3")])
        );
    }

    const started = performance.now();
    const result = buildTurnRestrictions(relations, graph);
    const elapsedMs = performance.now() - started;

    assert.equal(result.statistics.supportedRestrictions, 2000);
    assert.deepEqual([...asked].sort(), ["W1", "W2", "W3"]);
    assert.ok(elapsedMs < 2000, `took ${elapsedMs}ms`);
});

// ------------------------------------------
// Backward compatibility with aStarRouter.js
// ------------------------------------------

test("legacy via-node entries keep the exact shape A* consumes", () => {
    const result = run([
        relation(
            "no_left_turn",
            [from("W1"), viaNode("n2"), to("W2")],
            { except: "psv" }
        ),
        // Via-way restrictions must NOT leak into the legacy list.
        relation("no_left_turn", [from("W1"), viaWay("W2"), to("W3")])
    ]);

    assert.equal(result.restrictions.length, 1);
    assert.equal(result.normalizedRestrictions.length, 2);

    const legacy = result.restrictions[0];

    assert.deepEqual(Object.keys(legacy).sort(), [
        "except", "fromWayId", "relationId",
        "restriction", "toWayId", "viaNodeId"
    ]);

    assert.equal(legacy.fromWayId, "W1");
    assert.equal(legacy.viaNodeId, "n2");
    assert.equal(legacy.toWayId, "W2");
    assert.equal(legacy.restriction, "no_left_turn");
    assert.equal(legacy.except, "psv");
});

test("A* still honours legacy via-node restrictions produced by the parser", () => {
    //        W2 (a-b-c direct)     W3 (b-d) + W4 (d-c) detour
    const worldDefinition = {
        W1: { refs: ["a", "b"], oneway: "forward" },
        W2: { refs: ["b", "c"], oneway: "forward" },
        W3: { refs: ["b", "d"], oneway: "forward" },
        W4: { refs: ["d", "c"], oneway: "forward" }
    };

    const graph = makeGraph(worldDefinition);

    const coords = {
        a: [77.0, 12.0], b: [77.001, 12.0],
        c: [77.002, 12.0], d: [77.001, 12.001]
    };

    const nodes = new Map(
        Object.entries(coords).map(([id, [lon, lat]]) =>
            [id, { id, longitude: lon, latitude: lat }]
        )
    );

    const outgoing = new Map();
    const edgeToOsmWay = new Map();

    for (const [wayId, def] of Object.entries(worldDefinition)) {
        for (const edge of graph.getWay(wayId).edges) {
            const edgeRecord = {
                id: edge.edgeId,
                fromNode: edge.fromNode,
                toNode: edge.toNode,
                lengthMeters: 100,
                roadClass: "residential",
                geometry: []
            };

            if (!outgoing.has(edge.fromNode)) outgoing.set(edge.fromNode, []);
            outgoing.get(edge.fromNode).push(edgeRecord);
            edgeToOsmWay.set(edge.edgeId, wayId);
        }
    }

    const network = {
        getNode: id => nodes.get(id),
        getOutgoingEdges: id => outgoing.get(id) ?? []
    };

    const unrestricted = findRoute({
        network, startNodeId: "a", destinationNodeId: "c",
        edgeToOsmWay, turnRestrictions: []
    });

    assert.deepEqual(unrestricted.nodes, ["a", "b", "c"]);

    const parsed = buildTurnRestrictions([
        relation("no_straight_on", [from("W1"), viaNode("b"), to("W2")])
    ], graph);

    const restricted = findRoute({
        network, startNodeId: "a", destinationNodeId: "c",
        edgeToOsmWay, turnRestrictions: parsed.restrictions
    });

    assert.deepEqual(restricted.nodes, ["a", "b", "d", "c"]);
});

// ------------------------------------------
// End-to-end through parseOsmFile
// ------------------------------------------

test("parseOsmFile wires the restriction graph index correctly", async () => {
    const xml = `<?xml version="1.0"?>
<osm version="0.6">
  <node id="1" lat="12.9000" lon="77.5000"/>
  <node id="2" lat="12.9000" lon="77.5010"/>
  <node id="3" lat="12.9000" lon="77.5020"/>
  <node id="4" lat="12.9000" lon="77.5030"/>
  <node id="5" lat="12.9010" lon="77.5030"/>
  <way id="100"><nd ref="1"/><nd ref="2"/><tag k="highway" v="residential"/></way>
  <way id="101"><nd ref="2"/><nd ref="3"/><tag k="highway" v="residential"/></way>
  <way id="102"><nd ref="3"/><nd ref="4"/><tag k="highway" v="residential"/></way>
  <way id="103"><nd ref="3"/><nd ref="5"/><tag k="highway" v="residential"/><tag k="oneway" v="-1"/></way>
  <way id="200"><nd ref="4"/><nd ref="5"/><tag k="highway" v="footway"/></way>
  <relation id="9001">
    <member type="way" ref="100" role="from"/>
    <member type="way" ref="101" role="via"/>
    <member type="way" ref="102" role="to"/>
    <tag k="type" v="restriction"/><tag k="restriction" v="no_u_turn"/>
  </relation>
  <relation id="9002">
    <member type="way" ref="100" role="from"/>
    <member type="node" ref="2" role="via"/>
    <member type="way" ref="101" role="to"/>
    <tag k="type" v="restriction"/><tag k="restriction" v="only_straight_on"/>
  </relation>
  <relation id="9003">
    <member type="way" ref="100" role="from"/>
    <member type="way" ref="101" role="via"/>
    <member type="way" ref="200" role="to"/>
    <tag k="type" v="restriction"/><tag k="restriction" v="no_left_turn"/>
  </relation>
  <relation id="9004">
    <member type="way" ref="101" role="from"/>
    <member type="node" ref="3" role="via"/>
    <member type="way" ref="103" role="to"/>
    <tag k="type" v="restriction"/><tag k="restriction" v="no_right_turn"/>
  </relation>
  <relation id="9005">
    <member type="way" ref="100" role="from"/>
    <member type="way" ref="404" role="via"/>
    <member type="way" ref="102" role="to"/>
    <tag k="type" v="restriction"/><tag k="restriction" v="no_u_turn"/>
  </relation>
</osm>`;

    const file = path.join(
        fs.mkdtempSync(path.join(os.tmpdir(), "osm-")),
        "tiny.osm"
    );

    fs.writeFileSync(file, xml);

    const result = await parseOsmFile(file);
    const stats = result.statistics.turnRestrictionStatistics;

    assert.equal(stats.totalRestrictionRelations, 5);
    assert.equal(
        stats.supportedRestrictions + stats.unsupportedRestrictions,
        5
    );

    const byId = new Map(
        result.normalizedTurnRestrictions.map(r => [r.relationId, r])
    );

    // 9001: via-way, validated against the real directed graph.
    assert.equal(byId.get("9001").viaShape, "singleViaWay");
    assert.deepEqual(byId.get("9001").junctionNodeIds, ["2", "3"]);

    // 9002: classic via-node restriction stays in the legacy list too.
    assert.equal(byId.get("9002").viaShape, "viaNode");
    assert.deepEqual(
        result.turnRestrictions.map(r => r.relationId),
        ["9002", "9004"].filter(id => byId.has(id))
    );

    const reasons = Object.fromEntries(
        result.unsupportedRelationDetails.map(d => [d.relationId, d.reason])
    );

    // 9003: footway is not in the vehicle graph.
    assert.equal(reasons["9003"], "missingReferencedWay");

    // 9005: way 404 does not exist at all.
    assert.equal(reasons["9005"], "missingReferencedWay");

    // 9004: way 103 is one-way 5 -> 3 (oneway=-1), so it cannot be
    // entered from node 3. Must be rejected as a direction mismatch.
    assert.equal(reasons["9004"], "directionMismatch");
    assert.equal(byId.has("9004"), false);

    // Existing result properties are still present.
    assert.ok(result.edgeToOsmWay instanceof Map);
    assert.equal(
        result.statistics.validViaNodeRestrictions,
        result.turnRestrictions.length
    );
    assert.equal(
        result.statistics.unsupportedRestrictions,
        stats.unsupportedRestrictions
    );
});
