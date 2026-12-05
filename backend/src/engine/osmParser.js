import fs from "node:fs";
import { SaxesParser } from "saxes";
import { RoadNetwork } from "./roadNetwork.js";

const VEHICLE_ROAD_CLASSES = new Set([
    "motorway",
    "motorway_link",
    "trunk",
    "trunk_link",
    "primary",
    "primary_link",
    "secondary",
    "secondary_link",
    "tertiary",
    "tertiary_link",
    "unclassified",
    "residential",
    "living_street",
    "service",
    "road",
    "track"
]);

function haversineDistanceMeters(a, b) {
    const R = 6371000;
    const toRadians = value => value * Math.PI / 180;

    const lat1 = toRadians(a.latitude);
    const lat2 = toRadians(b.latitude);
    const deltaLat = toRadians(b.latitude - a.latitude);
    const deltaLon = toRadians(b.longitude - a.longitude);

    const h =
        Math.sin(deltaLat / 2) ** 2 +
        Math.cos(lat1) *
        Math.cos(lat2) *
        Math.sin(deltaLon / 2) ** 2;

    return 2 * R * Math.asin(Math.sqrt(h));
}

function parseMaxSpeed(value) {
    if (!value) return null;

    const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*(mph|km\/h|kph)?$/i);

    if (!match) return null;

    const speed = Number(match[1]);

    if (!Number.isFinite(speed) || speed <= 0) return null;

    return match[2]?.toLowerCase() === "mph"
        ? speed * 1.609344
        : speed;
}

function parseLaneCount(value) {
    if (!value) return null;

    const match = value.trim().match(/^\d+$/);
    if (!match) return null;

    const count = Number(value);

    return Number.isInteger(count) && count > 0
        ? count
        : null;
}


function getAmbulanceAccess(tags) {
    const emergency = tags.emergency?.toLowerCase();

    // Explicit emergency-vehicle access information.
    if (["yes", "designated"].includes(emergency)) {
        return "allowed";
    }

    if (emergency === "no") {
        return "denied";
    }

    // Generic access restrictions do not automatically establish
    // whether an ambulance is legally permitted to use the road.
    return "unknown";
}


function getOneWayDirection(tags) {
    const value = tags.oneway?.toLowerCase();

    if (["-1", "reverse"].includes(value)) {
        return "reverse";
    }

    if (["yes", "1", "true"].includes(value)) {
        return "forward";
    }

    if (["no", "0", "false"].includes(value)) {
        return "both";
    }

    // Roundabouts are normally one-way unless explicitly overridden.
    if (tags.junction?.toLowerCase() === "roundabout") {
        return "forward";
    }

    return "both";
}

function isVehicleRoad(tags) {
    return VEHICLE_ROAD_CLASSES.has(tags.highway);
}

function addNodeIfMissing(network, nodeId, coordinates) {
    if (!network.getNode(nodeId)) {
        network.addNode({
            id: nodeId,
            longitude: coordinates.longitude,
            latitude: coordinates.latitude
        });
    }
}



// ==========================================
// TURN RESTRICTIONS
// ==========================================
//
// buildTurnRestrictions(relations, graph, options)
//
// Converts raw OSM restriction relations into normalized, graph-validated
// movement sequences:
//
//     FROM way -> VIA member(s) -> TO way
//
// A relation is reported as supported ONLY when its complete sequence can
// be mapped onto the directed road graph unambiguously. Everything else is
// preserved in `unsupportedRelationDetails` with a specific reason.
//
// ------------------------------------------
// `graph` (restriction graph context)
// ------------------------------------------
//
//   graph.getWay(wayId) -> undefined | {
//       refs:  ordered OSM node refs of the way,
//       edges: [{ edgeId, fromNode, toNode, segmentIndex, direction }]
//   }
//   graph.hasNode(nodeId) -> boolean
//
// `getWay` must return `undefined` for ways that are not in the road graph
// (for example non-vehicle ways). `edges` holds the directed edges that
// actually exist in the graph, so skipped or one-way segments are already
// reflected. If `graph` is omitted, nothing can be validated and every
// structurally valid relation is reported as `missingGraphConnectivityInfo`.
//
// ------------------------------------------
// `options`
// ------------------------------------------
//
//   options.restrictionTypes: Map(restrictionValue -> "NO" | "ONLY")
//       Overrides RESTRICTION_TYPE_REGISTRY, so new OSM values can be
//       introduced without touching the function.

export const RESTRICTION_TYPE_REGISTRY = new Map([
    ["no_left_turn", "NO"],
    ["no_right_turn", "NO"],
    ["no_straight_on", "NO"],
    ["no_u_turn", "NO"],
    ["no_entry", "NO"],
    ["no_exit", "NO"],
    ["only_left_turn", "ONLY"],
    ["only_right_turn", "ONLY"],
    ["only_straight_on", "ONLY"],
    ["only_u_turn", "ONLY"]
]);

export const UNSUPPORTED_REASON_KEYS = [
    "missingRestrictionTag",
    "missingFromMember",
    "multipleFromMembers",
    "missingToMember",
    "multipleToMembers",
    "missingViaMember",
    "invalidFromMemberType",
    "invalidToMemberType",
    "unsupportedViaType",
    "missingReferencedWay",
    "missingReferencedNode",
    "disconnectedWaySequence",
    "directionMismatch",
    "unsupportedRestrictionValue",
    "conditionalRestrictionNotSupported",
    "ambiguousSequence",
    "missingGraphConnectivityInfo"
];

const VIA_SHAPES = [
    "viaNode",
    "singleViaWay",
    "multipleVia",
    "mixedVia"
];

const idOf = value => String(value);

function copyMembers(members) {
    return members.map(member => ({
        type: member.type,
        ref: member.ref,
        role: member.role
    }));
}

function collectConditionalTags(tags) {
    const conditional = {};

    for (const [key, value] of Object.entries(tags)) {
        if (
            key.startsWith("restriction") &&
            key.endsWith(":conditional")
        ) {
            conditional[key] = value;
        }
    }

    return conditional;
}

function parseExceptionList(value) {
    if (!value) return [];

    return value
        .split(";")
        .map(item => item.trim())
        .filter(Boolean);
}

// via-node, single via-way, multiple (same-type) via, or mixed.
function classifyViaShape(via) {
    if (via.length === 0) return null;

    if (via.some(m => m.type !== "node" && m.type !== "way")) {
        return null;
    }

    const nodeCount = via.filter(m => m.type === "node").length;
    const wayCount = via.length - nodeCount;

    if (via.length === 1) {
        return nodeCount === 1 ? "viaNode" : "singleViaWay";
    }

    return nodeCount > 0 && wayCount > 0
        ? "mixedVia"
        : "multipleVia";
}

// ------------------------------------------
// Lazy, per-call lookups over the restriction graph context.
// Only ways referenced by restrictions are ever touched.
// ------------------------------------------


function createGraphAccess(graph) {
    const usable =
        graph &&
        typeof graph.getWay === "function" &&
        typeof graph.hasNode === "function";

    const wayCache = new Map();

    function getWay(wayId) {
        const key = idOf(wayId);

        if (wayCache.has(key)) return wayCache.get(key);

        const raw = graph.getWay(wayId);
        let entry;

        if (raw === undefined || raw === null) {
            entry = { status: "missing" };
        } else if (
            !Array.isArray(raw.refs) ||
            !Array.isArray(raw.edges)
        ) {
            entry = {
                status: "incomplete",
                problem: "way entry lacks refs or edges arrays"
            };
        } else if (
            raw.refs.length < 2 ||
            raw.refs.some(ref => ref === undefined || ref === null)
        ) {
            entry = {
                status: "incomplete",
                problem: "way has invalid or insufficient node references"
            };
        } else if (raw.edges.length === 0) {
            entry = {
                status: "incomplete",
                problem: "way has no directed edges in the graph"
            };
        } else {
            const refs = raw.refs.map(idOf);
            const refSet = new Set(refs);
            const startNodes = new Set();
            const endNodes = new Set();

            // Each OSM segment has its own permitted travel directions.
            // Segment i connects refs[i] and refs[i + 1].
            const segmentDirections = Array.from(
                { length: refs.length - 1 },
                () => new Set()
            );

            let invalidEdge = null;

            for (const edge of raw.edges) {
                const index = edge.segmentIndex;
                const direction = edge.direction;

                if (
                    !Number.isInteger(index) ||
                    index < 0 ||
                    index >= refs.length - 1
                ) {
                    invalidEdge = "edge has invalid segmentIndex";
                    break;
                }

                if (
                    direction !== "forward" &&
                    direction !== "reverse"
                ) {
                    invalidEdge = "edge has invalid direction";
                    break;
                }

                const from = idOf(edge.fromNode);
                const to = idOf(edge.toNode);

                const expectedFrom =
                    direction === "forward"
                        ? refs[index]
                        : refs[index + 1];

                const expectedTo =
                    direction === "forward"
                        ? refs[index + 1]
                        : refs[index];

                // Do not accept an edge merely because its endpoints
                // happen to belong to this way.
                if (
                    from !== expectedFrom ||
                    to !== expectedTo
                ) {
                    invalidEdge =
                        "edge endpoints do not match its OSM segment";
                    break;
                }

                segmentDirections[index].add(direction);
                startNodes.add(from);
                endNodes.add(to);
            }

            if (invalidEdge) {
                entry = {
                    status: "incomplete",
                    problem: invalidEdge
                };
            } else {
                const refCount = refs.length;

                entry = {
                    status: "ok",
                    refs,
                    refSet,
                    startNodes,
                    endNodes,
                    segmentDirections,
                    isClosed:
                        refCount >= 3 &&
                        refs[0] === refs[refCount - 1]
                };
            }
        }

        wayCache.set(key, entry);
        return entry;
    }

    // A traversal must follow consecutive OSM segment positions.
    // Node IDs alone are insufficient because a way can revisit a node.
    function canTraverse(wayId, entryNode, exitNode) {
        const way = getWay(wayId);

        if (way.status !== "ok") return false;

        const entry = idOf(entryNode);
        const exit = idOf(exitNode);
        const refs = way.refs;

        const entryPositions = [];
        const exitPositions = [];

        for (let i = 0; i < refs.length; i++) {
            if (refs[i] === entry) entryPositions.push(i);
            if (refs[i] === exit) exitPositions.push(i);
        }

        // Try every occurrence pair. This preserves repeated-node
        // positions instead of collapsing them into a single graph node.
        for (const start of entryPositions) {
            for (const end of exitPositions) {
                if (start === end) continue;

                const step = end > start ? 1 : -1;
                let valid = true;

                for (
                    let position = start;
                    position !== end;
                    position += step
                ) {
                    const segmentIndex =
                        step === 1 ? position : position - 1;

                    const requiredDirection =
                        step === 1 ? "forward" : "reverse";

                    if (
                        !way.segmentDirections[segmentIndex]
                            .has(requiredDirection)
                    ) {
                        valid = false;
                        break;
                    }
                }

                if (valid) return true;
            }
        }

        return false;
    }

    return {
        usable: Boolean(usable),
        getWay,
        canTraverse,
        hasNode: nodeId => Boolean(graph.hasNode(nodeId))
    };
}

// ------------------------------------------
// Sequence interpretation
// ------------------------------------------
//
// Via members are walked in their original order and turned into:
//
//   ways[]  : [from, ...via ways, to]
//   pins[i] : via node (or null) fixed at the junction between
//             ways[i] and ways[i + 1]
//
// A via node therefore pins the junction between the two ways around it.
// Two via nodes with no way between them cannot be interpreted.

function interpretSequence(fromMember, viaMembers, toMember) {
    const ways = [{ wayId: fromMember.ref, role: "from" }];
    const pins = [];

    let pendingNode = null;

    for (let index = 0; index < viaMembers.length; index++) {
        const member = viaMembers[index];

        if (member.type === "node") {
            if (pendingNode !== null) {
                return {
                    ambiguous: true,
                    details: {
                        problem:
                            "consecutive via nodes without a way between them",
                        viaPositions: [pendingNode.position, index],
                        nodeIds: [pendingNode.ref, member.ref]
                    }
                };
            }

            pendingNode = { ref: member.ref, position: index };
        } else {
            pins[ways.length - 1] = pendingNode;
            pendingNode = null;
            ways.push({ wayId: member.ref, role: "via", position: index });
        }
    }

    pins[ways.length - 1] = pendingNode;
    ways.push({ wayId: toMember.ref, role: "to" });

    for (let i = 0; i < ways.length - 1; i++) {
        pins[i] = pins[i] ?? null;
    }

    return { ambiguous: false, ways, pins };
}

// ------------------------------------------
// Graph validation of an interpreted sequence
// ------------------------------------------

function validateSequenceAgainstGraph(sequence, graphAccess) {
    const { ways, pins } = sequence;
    const fail = (reason, details) => ({ ok: false, reason, details });

    if (!graphAccess.usable) {
        return fail("missingGraphConnectivityInfo", {
            problem: "no restriction graph context was provided"
        });
    }

    // 1. Every referenced way must exist in the road graph.
    const missingWays = [];
    const incompleteWays = [];

    ways.forEach((entry, position) => {
        const way = graphAccess.getWay(entry.wayId);

        if (way.status === "missing") {
            missingWays.push({
                wayId: entry.wayId,
                role: entry.role,
                sequencePosition: position
            });
        } else if (way.status === "incomplete") {
            incompleteWays.push({
                wayId: entry.wayId,
                role: entry.role,
                sequencePosition: position,
                problem: way.problem
            });
        }
    });

    if (missingWays.length > 0) {
        return fail("missingReferencedWay", {
            missingWays,
            note: "way is not part of the vehicle road graph"
        });
    }

    // 2. Every referenced via node must exist in the graph.
    const missingNodes = [];

    pins.forEach((pin, junctionIndex) => {
        if (pin && !graphAccess.hasNode(pin.ref)) {
            missingNodes.push({
                nodeId: pin.ref,
                viaPosition: pin.position,
                junctionIndex
            });
        }
    });

    if (missingNodes.length > 0) {
        return fail("missingReferencedNode", { missingNodes });
    }

    // 3. A way that exists but has no usable edges gives us nothing
    //    to validate against.
    if (incompleteWays.length > 0) {
        return fail("missingGraphConnectivityInfo", { incompleteWays });
    }

    // 4. Candidate junction nodes for each transition ways[i] -> ways[i+1].
    //    A candidate must be physically shared, enterable-from and
    //    exitable-to in the permitted direction, and match any via node.
    const junctionCount = ways.length - 1;
    const candidates = [];

    for (let i = 0; i < junctionCount; i++) {
        const from = ways[i];
        const to = ways[i + 1];
        const fromWay = graphAccess.getWay(from.wayId);
        const toWay = graphAccess.getWay(to.wayId);
        const pin = pins[i];

        const transition = {
            junctionIndex: i,
            fromWayId: from.wayId,
            toWayId: to.wayId
        };

        let shared;

        if (pin) {
            const pinId = idOf(pin.ref);

            const missingOn = [];
            if (!fromWay.refSet.has(pinId)) missingOn.push(from.wayId);
            if (!toWay.refSet.has(pinId)) missingOn.push(to.wayId);

            if (missingOn.length > 0) {
                return fail("disconnectedWaySequence", {
                    ...transition,
                    problem: "via node is not a node of the adjacent way(s)",
                    viaNodeId: pin.ref,
                    wayIdsLackingNode: missingOn
                });
            }

            shared = [pinId];
        } else {
            shared = [...fromWay.refSet].filter(node =>
                toWay.refSet.has(node)
            );

            if (shared.length === 0) {
                return fail("disconnectedWaySequence", {
                    ...transition,
                    problem: "consecutive ways share no node"
                });
            }
        }

        const usable = shared.filter(node =>
            fromWay.endNodes.has(node) &&
            toWay.startNodes.has(node)
        );

        if (usable.length === 0) {
            return fail("directionMismatch", {
                ...transition,
                problem:
                    "ways share a node but cannot be traversed " +
                    "in the required direction",
                sharedNodeIds: shared,
                incomingWayCanArriveAtSharedNode:
                    shared.some(node => fromWay.endNodes.has(node)),
                outgoingWayCanLeaveFromSharedNode:
                    shared.some(node => toWay.startNodes.has(node))
            });
        }

        candidates.push(usable);
    }

    // 5. Chain the junctions. A via way ways[i] must be traversable
    //    from its entry junction to its exit junction.
    //    counts[i] : junction -> number of valid chains reaching it (max 2).
    const counts = [];

    counts[0] = new Map(candidates[0].map(node => [node, 1]));

    for (let i = 1; i < junctionCount; i++) {
        const layer = new Map();

        for (const exit of candidates[i]) {
            let total = 0;

            for (const entry of candidates[i - 1]) {
                const previous = counts[i - 1].get(entry) ?? 0;

                if (
                    previous > 0 &&
                    graphAccess.canTraverse(ways[i].wayId, entry, exit)
                ) {
                    total += previous;
                }
            }

            layer.set(exit, Math.min(2, total));
        }

        counts[i] = layer;

        if ([...layer.values()].every(count => count === 0)) {
            return fail("directionMismatch", {
                problem:
                    "via way cannot be traversed from any valid entry " +
                    "junction to any valid exit junction",
                viaWayId: ways[i].wayId,
                sequencePosition: i,
                entryJunctionCandidates: candidates[i - 1],
                exitJunctionCandidates: candidates[i]
            });
        }
    }

    // 6. Recover up to two complete chains (backwards over positive counts).
    const chains = [];
    const last = junctionCount - 1;

    function collect(layerIndex, node, suffix) {
        if (chains.length >= 2) return;

        const chain = [node, ...suffix];

        if (layerIndex === 0) {
            chains.push(chain);
            return;
        }

        for (const entry of candidates[layerIndex - 1]) {
            if (
                (counts[layerIndex - 1].get(entry) ?? 0) > 0 &&
                graphAccess.canTraverse(
                    ways[layerIndex].wayId,
                    entry,
                    node
                )
            ) {
                collect(layerIndex - 1, entry, chain);
            }
        }
    }

    for (const node of candidates[last]) {
        if ((counts[last].get(node) ?? 0) > 0) {
            collect(last, node, []);
        }
    }

    if (chains.length === 0) {
        // Not reachable in practice; never fall through to "supported".
        return fail("directionMismatch", {
            problem: "no directed chain of junctions exists"
        });
    }

    if (chains.length > 1) {
        return fail("ambiguousSequence", {
            problem:
                "more than one directed junction chain satisfies " +
                "the sequence",
            junctionChains: chains
        });
    }

    return { ok: true, junctionNodeIds: chains[0] };
}

// ------------------------------------------
// Relation evaluation (structure -> sequence -> graph)
// ------------------------------------------

function evaluateRelation(relation, graphAccess, restrictionTypes) {
    const tags = relation.tags ?? {};
    const members = relation.members ?? [];
    const fail = (reason, details = {}) => ({ ok: false, reason, details });

    const conditionalTags = collectConditionalTags(tags);
    const hasConditional = Object.keys(conditionalTags).length > 0;

    const restriction = tags.restriction;

    if (!restriction) {
        return hasConditional
            ? fail("conditionalRestrictionNotSupported", {
                conditionalTags,
                note:
                    "only a conditional restriction is tagged; " +
                    "conditions are not evaluated"
            })
            : fail("missingRestrictionTag");
    }

    const fromMembers = members.filter(m => m.role === "from");
    const toMembers = members.filter(m => m.role === "to");
    const viaMembers = members.filter(m => m.role === "via");

    if (fromMembers.length === 0) return fail("missingFromMember");

    if (fromMembers.length > 1) {
        return fail("multipleFromMembers", {
            count: fromMembers.length,
            fromRefs: fromMembers.map(m => m.ref)
        });
    }

    if (toMembers.length === 0) return fail("missingToMember");

    if (toMembers.length > 1) {
        return fail("multipleToMembers", {
            count: toMembers.length,
            toRefs: toMembers.map(m => m.ref)
        });
    }

    const from = fromMembers[0];
    const to = toMembers[0];

    if (from.type !== "way") {
        return fail("invalidFromMemberType", { type: from.type });
    }

    if (to.type !== "way") {
        return fail("invalidToMemberType", { type: to.type });
    }

    if (viaMembers.length === 0) return fail("missingViaMember");

    const badVia = viaMembers
        .map((member, position) => ({ ...member, position }))
        .filter(m => m.type !== "node" && m.type !== "way");

    if (badVia.length > 0) {
        return fail("unsupportedViaType", {
            unsupportedViaMembers: badVia.map(m => ({
                type: m.type,
                ref: m.ref,
                viaPosition: m.position
            }))
        });
    }

    const kind = restrictionTypes.get(restriction);

    if (!kind) {
        return fail("unsupportedRestrictionValue", {
            value: restriction
        });
    }

    const sequence = interpretSequence(from, viaMembers, to);

    if (sequence.ambiguous) {
        return fail("ambiguousSequence", sequence.details);
    }

    const graphResult = validateSequenceAgainstGraph(
        sequence,
        graphAccess
    );

    if (!graphResult.ok) {
        return fail(graphResult.reason, graphResult.details);
    }

    const viaShape = classifyViaShape(viaMembers);
    const exceptionList = parseExceptionList(tags.except);

    return {
        ok: true,
        normalized: {
            relationId: relation.id,
            restriction,
            restrictionKind: kind,

            fromWayId: from.ref,

            // Always an ordered collection, even for one member.
            via: viaMembers.map(member => ({
                type: member.type,
                ref: member.ref
            })),

            toWayId: to.ref,

            // [from, ...viaWays, to] and the resolved junction node between
            // each consecutive pair (junctionNodeIds[i] joins
            // wayChain[i] and wayChain[i + 1]).
            wayChain: sequence.ways.map(entry => entry.wayId),
            junctionNodeIds: graphResult.junctionNodeIds,

            viaShape,

            // Preserved verbatim; no vehicle-class interpretation here.
            except: tags.except ?? null,
            exceptList: exceptionList,

            conditional: hasConditional ? { ...conditionalTags } : null,
            requiresConditionalEvaluation: hasConditional,

            validationStatus: "VALID",
            supportStatus: hasConditional
                ? "REQUIRES_CONDITIONAL_EVALUATION"
                : "SUPPORTED",

            tags: { ...tags },
            members: copyMembers(members)
        },
        viaShape,
        hasConditional
    };
}

export function buildTurnRestrictions(
    relations,
    graph = null,
    options = {}
) {
    const restrictionTypes =
        options.restrictionTypes ?? RESTRICTION_TYPE_REGISTRY;

    const graphAccess = createGraphAccess(graph);

    // Every supported restriction, in the normalized format.
    const normalizedRestrictions = [];

    // Existing via-node format consumed by aStarRouter.js (unchanged).
    const restrictions = [];

    const unsupportedRelationDetails = [];

    const unsupportedReasons = Object.fromEntries(
        UNSUPPORTED_REASON_KEYS.map(key => [key, 0])
    );

    const supportedShapes = Object.fromEntries(
        VIA_SHAPES.map(shape => [shape, 0])
    );

    const unsupportedShapes = {
        ...Object.fromEntries(VIA_SHAPES.map(shape => [shape, 0])),
        unclassified: 0
    };

    const supportedByKind = {};
    const supportedByValue = {};
    const unsupportedByValue = {};

    let conditionalSupported = 0;
    let conditionalUnsupported = 0;
    let supportedWithExcept = 0;

    for (const relation of relations) {
        const result = evaluateRelation(
            relation,
            graphAccess,
            restrictionTypes
        );

        if (result.ok) {
            const entry = result.normalized;

            normalizedRestrictions.push(entry);

            supportedShapes[result.viaShape]++;

            supportedByKind[entry.restrictionKind] =
                (supportedByKind[entry.restrictionKind] ?? 0) + 1;

            supportedByValue[entry.restriction] =
                (supportedByValue[entry.restriction] ?? 0) + 1;

            if (result.hasConditional) conditionalSupported++;
            if (entry.except !== null) supportedWithExcept++;

           // Only unconditional via-node restrictions may enter the
            // legacy A* list. Conditional restrictions require evaluation first.
            if (result.viaShape === "viaNode" && !result.hasConditional) {
                restrictions.push({
                    relationId: relation.id,
                    fromWayId: entry.fromWayId,
                    viaNodeId: entry.via[0].ref,
                    toWayId: entry.toWayId,
                    restriction: entry.restriction,
                    except: relation.tags.except ?? null
                });
            }

            continue;
        }

        const tags = relation.tags ?? {};
        const members = relation.members ?? [];

        unsupportedReasons[result.reason]++;

        const shape =
            classifyViaShape(members.filter(m => m.role === "via")) ??
            "unclassified";

        unsupportedShapes[shape]++;

        const valueKey = tags.restriction ?? "<none>";
        unsupportedByValue[valueKey] =
            (unsupportedByValue[valueKey] ?? 0) + 1;

        if (Object.keys(collectConditionalTags(tags)).length > 0) {
            conditionalUnsupported++;
        }

        unsupportedRelationDetails.push({
            relationId: relation.id,
            reason: result.reason,
            details: result.details,
            tags: { ...tags },
            members: copyMembers(members)
        });
    }

    const unsupported = unsupportedRelationDetails.length;

    return {
        // Legacy via-node list (same shape the A* router already uses).
        restrictions,

        // All supported restrictions: via-node, via-way, multiple, mixed.
        normalizedRestrictions,

        unsupported,
        unsupportedReasons,
        unsupportedRelationDetails,

        statistics: {
            totalRestrictionRelations: relations.length,
            supportedRestrictions: normalizedRestrictions.length,
            unsupportedRestrictions: unsupported,

            // Supported restrictions by via shape.
            viaNodeRestrictions: supportedShapes.viaNode,
            singleViaWayRestrictions: supportedShapes.singleViaWay,
            multipleViaRestrictions: supportedShapes.multipleVia,
            mixedViaRestrictions: supportedShapes.mixedVia,

            viaShapes: {
                supported: supportedShapes,
                unsupported: unsupportedShapes
            },

            supportedByKind,
            supportedByValue,
            unsupportedByValue,

            unsupportedReasons,

            requiringConditionalEvaluation:
                conditionalSupported + conditionalUnsupported,
            conditionalSupported,
            conditionalUnsupported,

            supportedWithExceptTag: supportedWithExcept
        }
    };
}



export async function parseOsmFile(filePath) {
    const network = new RoadNetwork();

    // OSM nodes: node ID -> coordinates.
    const coordinates = new Map();

    // Only vehicle-road ways are retained.
    const ways = [];

    // Turn-restriction relations are retained separately.
    const relations = [];

    let currentElement = null;
    let currentWay = null;
    let currentRelation = null;

    return new Promise((resolve, reject) => {
        const parser = new SaxesParser({ xmlns: false });

        const input = fs.createReadStream(filePath, {
            encoding: "utf8"
        });

        let finished = false;

        function fail(error) {
            if (finished) return;

            finished = true;
            input.destroy();
            reject(error);
        }

        parser.on("opentag", tag => {
            const attributes = tag.attributes;

            if (tag.name === "node") {
                currentElement = "node";

                const longitude = Number(attributes.lon);
                const latitude = Number(attributes.lat);

                if (
                    Number.isFinite(longitude) &&
                    Number.isFinite(latitude)
                ) {
                    coordinates.set(attributes.id, {
                        longitude,
                        latitude
                    });
                }
            }

            if (tag.name === "way") {
                currentElement = "way";

                currentWay = {
                    id: attributes.id,
                    refs: [],
                    tags: {}
                };
            }

            if (tag.name === "relation") {
                currentElement = "relation";

                currentRelation = {
                    id: attributes.id,
                    members: [],
                    tags: {}
                };
            }

            if (tag.name === "nd" && currentElement === "way") {
                currentWay.refs.push(attributes.ref);
            }

            if (tag.name === "member" && currentElement === "relation") {
                currentRelation.members.push({
                    type: attributes.type,
                    ref: attributes.ref,
                    role: attributes.role
                });
            }

            if (tag.name === "tag") {
                if (currentElement === "way") {
                    currentWay.tags[attributes.k] = attributes.v;
                }

                if (currentElement === "relation") {
                    currentRelation.tags[attributes.k] = attributes.v;
                }
            }
        });

        parser.on("closetag", tag => {
            const tagName =
                typeof tag === "string" ? tag : tag.name;

            if (tagName === "way" && currentWay) {
                if (isVehicleRoad(currentWay.tags)) {
                    ways.push(currentWay);
                }

                currentWay = null;
                currentElement = null;
            }

            if (tagName === "relation" && currentRelation) {
                if (currentRelation.tags.type === "restriction") {
                    relations.push(currentRelation);
                }

                currentRelation = null;
                currentElement = null;
            }

            if (tagName === "node") {
                currentElement = null;
            }
        });

        parser.on("error", fail);

        // Build the road graph after the complete XML file is parsed.
        function finalize() {
            if (finished) return;

            try {
                const edgeToOsmWay = new Map();

                // Restriction validation index. Only ways referenced by a
                // restriction relation are indexed, so memory stays tiny and
                // no restriction ever scans the full edge list.
                const relevantWayIds = new Set();

                for (const relation of relations) {
                    for (const member of relation.members) {
                        if (member.type === "way") {
                            relevantWayIds.add(String(member.ref));
                        }
                    }
                }

                // way ID -> { refs, edges: directed edges actually added }
                const restrictionWayIndex = new Map();

                let skippedMissingCoordinates = 0;
                let skippedZeroLengthSegments = 0;
                let skippedInvalidSegments = 0;

                for (const way of ways) {
                    const direction = getOneWayDirection(way.tags);
                    const ambulanceAccess = getAmbulanceAccess(way.tags);
                    const maxSpeedKph = parseMaxSpeed(way.tags.maxspeed);
                    const laneCount = parseLaneCount(way.tags.lanes);

                    let wayIndexEntry = null;

                    if (relevantWayIds.has(String(way.id))) {
                        wayIndexEntry = { refs: way.refs, edges: [] };
                        restrictionWayIndex.set(
                            String(way.id),
                            wayIndexEntry
                        );
                    }

                    for (let i = 0; i < way.refs.length - 1; i++) {
                        const firstId = way.refs[i];
                        const secondId = way.refs[i + 1];

                        const first = coordinates.get(firstId);
                        const second = coordinates.get(secondId);

                        if (!first || !second) {
                            skippedMissingCoordinates++;
                            continue;
                        }

                        const lengthMeters = haversineDistanceMeters(
                            first,
                            second
                        );

                        if (
                            !Number.isFinite(lengthMeters) ||
                            lengthMeters <= 0
                        ) {
                            skippedZeroLengthSegments++;
                            continue;
                        }

                        const directions = direction === "both"
                            ? ["forward", "reverse"]
                            : [direction];

                        for (const travelDirection of directions) {
                            const forward =
                                travelDirection === "forward";

                            const fromId = forward ? firstId : secondId;
                            const toId = forward ? secondId : firstId;

                            const fromCoordinates =
                                forward ? first : second;

                            const toCoordinates =
                                forward ? second : first;

                            try {
                                addNodeIfMissing(
                                    network,
                                    fromId,
                                    fromCoordinates
                                );

                                addNodeIfMissing(
                                    network,
                                    toId,
                                    toCoordinates
                                );

                                const edgeId =
                                    `osm-${way.id}-${i}-${travelDirection}`;

                                network.addDirectedEdge({
                                    id: edgeId,
                                    fromNode: fromId,
                                    toNode: toId,
                                    lengthMeters,
                                    geometry: [
                                        [
                                            fromCoordinates.longitude,
                                            fromCoordinates.latitude
                                        ],
                                        [
                                            toCoordinates.longitude,
                                            toCoordinates.latitude
                                        ]
                                    ],
                                    roadClass: way.tags.highway,
                                    roadName: way.tags.name ?? null,
                                    maxSpeedKph,
                                    laneCount,
                                    ambulanceAccess,
                                    source: "OSM"
                                });

                                edgeToOsmWay.set(edgeId, way.id);

                                wayIndexEntry?.edges.push({
                                    edgeId,
                                    fromNode: fromId,
                                    toNode: toId,
                                    segmentIndex: i,
                                    direction: travelDirection
                                });

                            } catch {
                                skippedInvalidSegments++;
                            }
                        }
                    }
                }

                // Process turn restrictions.
                const restrictionGraph = {
                    getWay: wayId =>
                        restrictionWayIndex.get(String(wayId)),
                    hasNode: nodeId =>
                        Boolean(network.getNode(nodeId))
                };

                const {
                    restrictions,
                    normalizedRestrictions,
                    unsupported,
                    unsupportedReasons,
                    unsupportedRelationDetails,
                    statistics: turnRestrictionStatistics
                } = buildTurnRestrictions(relations, restrictionGraph);

                // Mark parsing as complete before resolving.
                finished = true;

                resolve({
                    network,
                    edgeToOsmWay,

                    // Keep the existing property name used by A*.
                    // Still the via-node format; unchanged.
                    turnRestrictions: restrictions,

                    // All supported restrictions (via-node, via-way,
                    // multiple-via, mixed) with their full ordered
                    // sequence. Not yet consumed by A*.
                    normalizedTurnRestrictions: normalizedRestrictions,

                    // Diagnostic information for unsupported relations.
                    unsupportedRelationDetails,

                    statistics: {
                        parsedNodeCoordinates: coordinates.size,
                        vehicleRoadWays: ways.length,
                        parsedRestrictionRelations: relations.length,

                        validViaNodeRestrictions: restrictions.length,
                        unsupportedRestrictions: unsupported,

                        unsupportedRestrictionBreakdown:
                            unsupportedReasons,

                        turnRestrictionStatistics,

                        skippedMissingCoordinates,
                        skippedZeroLengthSegments,
                        skippedInvalidSegments,

                        ...network.getStatistics()
                    }
                });

            } catch (error) {
                fail(error);
            }
        }

        input.on("data", chunk => {
            if (finished) return;

            try {
                parser.write(chunk);
            } catch (error) {
                fail(error);
            }
        });

        input.on("end", () => {
            if (finished) return;

            try {
                parser.close();

                // Finalize only after the XML parser has closed.
                if (!finished) {
                    finalize();
                }

            } catch (error) {
                fail(error);
            }
        });

        input.on("error", fail);
    });
}
