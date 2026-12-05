
import { RoadNetwork } from "./roadNetwork.js";
import { findRoute } from "./aStarRouter.js";

const network = new RoadNetwork();

// Road network:
//
// A ---- B ---- D ---- E
//        |      |
//        C ------

const nodes = [
    { id: "A", longitude: 77.000, latitude: 12.000 },
    { id: "B", longitude: 77.001, latitude: 12.000 },
    { id: "C", longitude: 77.001, latitude: 12.001 },
    { id: "D", longitude: 77.002, latitude: 12.000 },
    { id: "E", longitude: 77.003, latitude: 12.000 }
];

for (const node of nodes) {
    network.addNode(node);
}

const edgeToOsmWay = new Map();

function addEdge(
    id,
    from,
    to,
    wayId,
    length,
    roadClass = "primary"
) {
    const fromNode = network.getNode(from);
    const toNode = network.getNode(to);

    network.addDirectedEdge({
        id,
        fromNode: from,
        toNode: to,
        lengthMeters: length,
        geometry: [
            [fromNode.longitude, fromNode.latitude],
            [toNode.longitude, toNode.latitude]
        ],
        roadClass,
        ambulanceAccess: "allowed"
    });

    edgeToOsmWay.set(id, wayId);
}

// A-B: W1
addEdge("AB", "A", "B", "W1", 100);
addEdge("BA", "B", "A", "W1", 100);

// B-D: W2
addEdge("BD", "B", "D", "W2", 100);
addEdge("DB", "D", "B", "W2", 100);

// B-C: W3
addEdge("BC", "B", "C", "W3", 100);
addEdge("CB", "C", "B", "W3", 100);

// C-D: W4
addEdge("CD", "C", "D", "W4", 100);
addEdge("DC", "D", "C", "W4", 100);

// D-E: W5
addEdge("DE", "D", "E", "W5", 100);
addEdge("ED", "E", "D", "W5", 100);


// ==========================================
// TEST HELPERS
// ==========================================

let passed = 0;
let failed = 0;

function test(name, result, expected) {
    const isPassed = expected(result);

    if (isPassed) {
        passed++;
    } else {
        failed++;
    }

    console.log(`${isPassed ? "PASS" : "FAIL"}: ${name}`);

    console.log({
        success: result.success,
        nodes: result.nodes,
        edges: result.edges.map(edge => edge.id),
        travelTime: result.totalTravelTimeSeconds
    });
}

function runTest(name, options, expected) {
    const result = findRoute({
        network,
        startNodeId: "A",
        destinationNodeId: "D",
        edgeToOsmWay,
        ...options
    });

    test(name, result, expected);
}

function runGeneralizedTest(
    name,
    normalizedTurnRestrictions,
    expected,
    destinationNodeId = "E",
    getEdgeCost = null
) {
    const result = findRoute({
        network,
        startNodeId: "A",
        destinationNodeId,
        edgeToOsmWay,
        normalizedTurnRestrictions,
        getEdgeCost
    });

    test(name, result, expected);
}


// ==========================================
// TEST 1: NORMAL SHORTEST ROUTE
// ==========================================

runTest(
    "Finds the shortest valid route",
    {},
    result =>
        result.success &&
        JSON.stringify(result.edges.map(edge => edge.id)) ===
        JSON.stringify(["AB", "BD"])
);


// ==========================================
// TEST 2: AVOID BLOCKED ROAD
// ==========================================

runTest(
    "Avoids blocked roads",
    {
        getEdgeCost: edge =>
            edge.id === "BD"
                ? { availability: "BLOCKED" }
                : 10
    },
    result =>
        result.success &&
        JSON.stringify(result.edges.map(edge => edge.id)) ===
        JSON.stringify(["AB", "BC", "CD"])
);


// ==========================================
// TEST 3: NO VALID ROUTE
// ==========================================

runTest(
    "Returns failure when no route exists",
    {
        getEdgeCost: edge =>
            ["AB", "BC", "BD"].includes(edge.id)
                ? { availability: "BLOCKED" }
                : 10
    },
    result => !result.success
);


// ==========================================
// TEST 4: NO VIA-NODE RESTRICTION
// ==========================================

runTest(
    "Enforces no_* via-node restriction",
    {
        turnRestrictions: [{
            relationId: "R1",
            fromWayId: "W1",
            viaNodeId: "B",
            toWayId: "W2",
            restriction: "no_right_turn"
        }]
    },
    result =>
        result.success &&
        JSON.stringify(result.edges.map(edge => edge.id)) ===
        JSON.stringify(["AB", "BC", "CD"])
);


// ==========================================
// TEST 5: ONLY VIA-NODE RESTRICTION
// ==========================================

runTest(
    "Enforces only_* via-node restriction",
    {
        turnRestrictions: [{
            relationId: "R2",
            fromWayId: "W1",
            viaNodeId: "B",
            toWayId: "W3",
            restriction: "only_straight_on"
        }]
    },
    result =>
        result.success &&
        JSON.stringify(result.edges.map(edge => edge.id)) ===
        JSON.stringify(["AB", "BC", "CD"])
);


// ==========================================
// TEST 6: VIA-WAY NO_* RESTRICTION
// ==========================================

const viaWayNoRestriction = {
    relationId: "R100",
    restriction: "no_straight_on",
    restrictionKind: "NO",

    fromWayId: "W1",

    via: [
        { type: "way", ref: "W2" }
    ],

    toWayId: "W5",

    wayChain: ["W1", "W2", "W5"],

    junctionNodeIds: ["B", "D"],

    viaShape: "singleViaWay",

    except: null,
    exceptList: [],

    conditional: null,
    requiresConditionalEvaluation: false,

    validationStatus: "VALID",
    supportStatus: "SUPPORTED"
};

runGeneralizedTest(
    "Enforces via-way no_* restriction",
    [viaWayNoRestriction],
    result =>
        result.success &&
        JSON.stringify(result.edges.map(edge => edge.id)) ===
        JSON.stringify(["AB", "BC", "CD", "DE"])
);


// ==========================================
// TEST 7: VIA-WAY ONLY_* RESTRICTION
// ==========================================

const viaWayOnlyRestriction = {
    ...viaWayNoRestriction,

    relationId: "R101",
    restriction: "only_straight_on",
    restrictionKind: "ONLY"
};

runGeneralizedTest(
    "Enforces via-way only_* restriction",
    [viaWayOnlyRestriction],

    result =>
        result.success &&
        JSON.stringify(result.edges.map(edge => edge.id)) ===
        JSON.stringify(["AB", "BC"]),

    "C",

    edge => {
        const costs = {
            AB: 10,
            BD: 10,
            DC: 10,
            BC: 50,
            DE: 10,
            ED: 1000
        };

        return costs[edge.id] ?? 10;
    }
);


// ==========================================
// TEST 8: MULTIPLE OVERLAPPING ONLY_*
// RESTRICTIONS
// ==========================================

// Both relations share the same from-way and via-way.
// They permit two alternative exits: W4 and W5.

const onlyRestrictionW4 = {
    ...viaWayNoRestriction,
    relationId: "R102",
    restriction: "only_straight_on",
    restrictionKind: "ONLY",
    toWayId: "W4",
    wayChain: ["W1", "W2", "W4"]
};

const onlyRestrictionW5 = {
    ...viaWayNoRestriction,
    relationId: "R103",
    restriction: "only_straight_on",
    restrictionKind: "ONLY",
    toWayId: "W5",
    wayChain: ["W1", "W2", "W5"]
};

const overlappingOnlyRestrictions = [
    onlyRestrictionW4,
    onlyRestrictionW5
];


// ==========================================
// TEST 8A: W4 IS A VALID EXIT
// ==========================================

runGeneralizedTest(
    "Allows W4 exit with overlapping only_* restrictions",
    overlappingOnlyRestrictions,

    result =>
        result.success &&
        JSON.stringify(result.edges.map(edge => edge.id)) ===
        JSON.stringify(["AB", "BD", "DC"]),

    "C",

    edge => {
        const costs = {
            AB: 10,
            BD: 10,
            DC: 10,
            BC: 1000,
            DE: 1000,
            ED: 1000
        };

        return costs[edge.id] ?? 10;
    }
);


// ==========================================
// TEST 8B: W5 IS A VALID EXIT
// ==========================================

runGeneralizedTest(
    "Allows W5 exit with overlapping only_* restrictions",
    overlappingOnlyRestrictions,

    result =>
        result.success &&
        JSON.stringify(result.edges.map(edge => edge.id)) ===
        JSON.stringify(["AB", "BD", "DE"]),

    "E",

    edge => {
        const costs = {
            AB: 10,
            BD: 10,
            DE: 10,
            BC: 1000,
            DC: 1000,
            ED: 1000
        };

        return costs[edge.id] ?? 10;
    }
);


// ==========================================
// TEST 9: REVERSE-DIRECTION VIA-WAY ROUTE
// ==========================================

// The restriction applies only to:
// W1 -> W2 -> W4
//
// Travelling in reverse:
// W4 -> W2 -> W1
// must not trigger the forward restriction.

const reverseDirectionResult = findRoute({
    network,
    startNodeId: "C",
    destinationNodeId: "A",
    edgeToOsmWay,

    normalizedTurnRestrictions: [
        onlyRestrictionW4
    ],

    getEdgeCost: edge => {
        const costs = {
            CD: 10,
            DB: 10,
            BA: 10,

            CB: 1000,
            BC: 1000,
            BD: 1000,
            AB: 1000,
            DE: 1000,
            ED: 1000
        };

        return costs[edge.id] ?? 1000;
    }
});

test(
    "Does not enforce forward via-way restriction in reverse direction",
    reverseDirectionResult,

    result =>
        result.success &&
        JSON.stringify(result.edges.map(edge => edge.id)) ===
        JSON.stringify(["CD", "DB", "BA"])
);

// ==========================================
// FINAL TEST SUMMARY
// ==========================================

console.log("\n========== TEST SUMMARY ==========");

console.log({
    passed,
    failed,
    total: passed + failed
});

if (failed > 0) {
    process.exitCode = 1;
}
