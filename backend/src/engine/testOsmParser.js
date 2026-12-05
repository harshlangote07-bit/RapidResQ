
import { parseOsmFile } from "./osmParser.js";

const filePath = "data/osm/processed/bengaluru_roads.osm";

console.log("Starting Bengaluru OSM parsing...");

try {
    const result = await parseOsmFile(filePath);

    // ==========================================
    // BUILD INDEX FOR TURN RESTRICTION VALIDATION
    // ==========================================

    const incomingWays = new Map();
    const outgoingWays = new Map();

    for (const edge of result.network.edges.values()) {
        const wayId = result.edgeToOsmWay.get(edge.id);

        if (!incomingWays.has(edge.toNode)) {
            incomingWays.set(edge.toNode, new Set());
        }

        if (!outgoingWays.has(edge.fromNode)) {
            outgoingWays.set(edge.fromNode, new Set());
        }

        incomingWays.get(edge.toNode).add(wayId);
        outgoingWays.get(edge.fromNode).add(wayId);
    }

    // ==========================================
    // VALIDATE TURN RESTRICTIONS
    // ==========================================

    let validRestrictions = 0;
    let missingIncoming = 0;
    let missingOutgoing = 0;
    let missingBoth = 0;

    for (const restriction of result.turnRestrictions) {
        const incoming =
            incomingWays.get(restriction.viaNodeId)
                ?.has(restriction.fromWayId) ?? false;

        const outgoing =
            outgoingWays.get(restriction.viaNodeId)
                ?.has(restriction.toWayId) ?? false;

        if (incoming && outgoing) {
            validRestrictions++;
        } else if (!incoming && !outgoing) {
            missingBoth++;
        } else if (!incoming) {
            missingIncoming++;
        } else {
            missingOutgoing++;
        }
    }

    console.log("\n========== TURN RESTRICTION VALIDATION ==========\n");

    console.table({
        totalRestrictions: result.turnRestrictions.length,
        validRestrictions,
        missingIncoming,
        missingOutgoing,
        missingBoth
    });

    // ==========================================
    // DISPLAY INVALID RESTRICTIONS
    // ==========================================

    console.log("\n========== INVALID RESTRICTIONS ==========\n");

    for (const restriction of result.turnRestrictions) {
        const incoming =
            incomingWays.get(restriction.viaNodeId)
                ?.has(restriction.fromWayId) ?? false;

        const outgoing =
            outgoingWays.get(restriction.viaNodeId)
                ?.has(restriction.toWayId) ?? false;

        if (!incoming || !outgoing) {
            console.log({
                ...restriction,
                incomingFound: incoming,
                outgoingFound: outgoing
            });
        }
    }

    // ==========================================
    // OSM PARSING RESULTS
    // ==========================================

    console.log("\n========== OSM PARSING RESULTS ==========\n");

    console.table(result.statistics);

    // ==========================================
    // SAMPLE NODES
    // ==========================================

    console.log("\n========== SAMPLE NODES ==========\n");

    console.log(
        [...result.network.nodes.values()].slice(0, 5)
    );

    // ==========================================
    // SAMPLE DIRECTED EDGES
    // ==========================================

    console.log("\n========== SAMPLE DIRECTED EDGES ==========\n");

    console.log(
        [...result.network.edges.values()].slice(0, 5)
    );

    // ==========================================
    // SAMPLE TURN RESTRICTIONS
    // ==========================================

    console.log("\n========== SAMPLE TURN RESTRICTIONS ==========\n");

    console.log(result.turnRestrictions.slice(0, 5));

    // ==========================================
    // OSM WAY MAPPING
    // ==========================================

    console.log("\n========== OSM WAY MAPPING ==========\n");

    console.log(
        [...result.edgeToOsmWay.entries()].slice(0, 5)
    );

    // ==========================================
    // ROAD CLASS DISTRIBUTION
    // ==========================================

    console.log("\n========== ROAD CLASS DISTRIBUTION ==========\n");

    const roadClasses = {};

    for (const edge of result.network.edges.values()) {
        roadClasses[edge.roadClass] =
            (roadClasses[edge.roadClass] || 0) + 1;
    }

    console.table(roadClasses);

    // ==========================================
    // AMBULANCE ACCESS DISTRIBUTION
    // ==========================================

    console.log("\n========== AMBULANCE ACCESS DISTRIBUTION ==========\n");

    const accessCounts = {};

    for (const edge of result.network.edges.values()) {
        accessCounts[edge.ambulanceAccess] =
            (accessCounts[edge.ambulanceAccess] || 0) + 1;
    }

    console.table(accessCounts);

    // ==========================================
    // KNOWN OSM WAY DIRECTION CHECK
    // ==========================================

    console.log("\n========== KNOWN OSM WAY DIRECTION CHECK ==========\n");

    for (const wayId of [
        "8294886",
        "8294933",
        "8656177",
        "8680571"
    ]) {
        const matchingEdges = [...result.edgeToOsmWay.entries()]
            .filter(([edgeId, osmWayId]) => osmWayId === wayId);

        console.log(`Way ${wayId}:`, matchingEdges);
    }

    // ==========================================
    // VIA-WAY RESTRICTION EXAMPLES
    // ==========================================

    console.log("\n========== VIA-WAY RESTRICTION EXAMPLES ==========\n");

    const viaWayExamples = result.unsupportedRelationDetails
        .filter(item => item.reason === "viaWayRestriction")
        .slice(0, 10);

    console.dir(viaWayExamples, { depth: null });

    // ==========================================
    // MULTIPLE-VIA RESTRICTION EXAMPLES
    // ==========================================

    console.log("\n========== MULTIPLE-VIA RESTRICTION EXAMPLES ==========\n");

    const multipleViaExamples = result.unsupportedRelationDetails
        .filter(item => item.reason === "multipleViaMembers")
        .slice(0, 10);

    console.dir(multipleViaExamples, { depth: null });

} catch (error) {
    console.error("OSM parsing failed:", error);
    process.exitCode = 1;
}
