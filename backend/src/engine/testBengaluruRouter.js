
import { parseOsmFile } from "./osmParser.js";
import { findRoute } from "./aStarRouter.js";
import { calculateEdgeCost } from "./edgeCostCalculator.js";

const FILE_PATH = "data/osm/processed/bengaluru_roads.osm";

// Approximate test coordinates
const START = {
    name: "BMS College of Engineering",
    latitude: 12.9416,
    longitude: 77.5651
};

const DESTINATION = {
    name: "Kempegowda International Airport",
    latitude: 13.1986,
    longitude: 77.7066
};

function toRadians(degrees) {
    return degrees * Math.PI / 180;
}

function distanceMeters(a, b) {
    const lat1 = toRadians(a.latitude);
    const lat2 = toRadians(b.latitude);

    const deltaLat = lat2 - lat1;
    const deltaLon = toRadians(b.longitude - a.longitude);

    const value =
        Math.sin(deltaLat / 2) ** 2 +
        Math.cos(lat1) *
        Math.cos(lat2) *
        Math.sin(deltaLon / 2) ** 2;

    return 6371000 * 2 * Math.atan2(
        Math.sqrt(value),
        Math.sqrt(1 - value)
    );
}

function findNearestNode(network, coordinates) {
    let nearestNode = null;
    let minimumDistance = Infinity;

    for (const node of network.nodes.values()) {
        const distance = distanceMeters(node, coordinates);

        if (distance < minimumDistance) {
            minimumDistance = distance;
            nearestNode = node;
        }
    }

    return {
        node: nearestNode,
        distanceMeters: minimumDistance
    };
}

async function main() {
    console.log("Loading Bengaluru road network...");

    const parsed = await parseOsmFile(FILE_PATH);

    console.log("Graph loaded:", parsed.statistics);

    const start = findNearestNode(parsed.network, START);

    const destination = findNearestNode(
        parsed.network,
        DESTINATION
    );

    if (!start.node || !destination.node) {
        throw new Error("Could not find route endpoint nodes.");
    }

    console.log("\nNearest road nodes:");

    console.table([
        {
            location: START.name,
            nodeId: start.node.id,
            distanceFromRequestedPoint:
                start.distanceMeters.toFixed(1) + " m"
        },
        {
            location: DESTINATION.name,
            nodeId: destination.node.id,
            distanceFromRequestedPoint:
                destination.distanceMeters.toFixed(1) + " m"
        }
    ]);

    console.log("\nCalculating route...");

    // Use one consistent timestamp for every edge evaluation.
    const routingNow = Date.now();

    const result = findRoute({
        network: parsed.network,

        startNodeId: start.node.id,
        destinationNodeId: destination.node.id,

        edgeToOsmWay: parsed.edgeToOsmWay,
        turnRestrictions: parsed.turnRestrictions,

        // Integrate the existing edge cost calculator.
        getEdgeCost: edge => {
            return calculateEdgeCost(edge, {
                now: routingNow
            });
        },

        // Current fallback speeds are at or below 60 km/h.
        maxHeuristicSpeedKph: 60
    });


// Verify which edge-cost sources were used on the final route.
const costSourceCounts = {};
const warningCounts = {};

let blockedEdgesOnRoute = 0;
let unknownEdgesOnRoute = 0;

for (const edge of result.edges) {
    const cost = calculateEdgeCost(edge, {
        now: routingNow
    });

    const source = cost.speedSource ?? cost.availability;

    costSourceCounts[source] =
        (costSourceCounts[source] || 0) + 1;

    if (cost.availability === "BLOCKED") {
        blockedEdgesOnRoute++;
    }

    if (cost.availability === "UNKNOWN") {
        unknownEdgesOnRoute++;
    }

    for (const warning of cost.warnings) {
        warningCounts[warning] =
            (warningCounts[warning] || 0) + 1;
    }
}

console.log("\n========== EDGE COST DIAGNOSTICS ==========");

console.log({
    costSourceCounts,
    warningCounts,
    blockedEdgesOnRoute,
    unknownEdgesOnRoute
});


    console.log("\n========== ROUTE RESULT ==========");

    console.log({
        success: result.success,
        exploredStates: result.exploredStates,
        totalNodes: result.nodes.length,
        totalEdges: result.edges.length,

        distanceKm:
            result.totalDistanceMeters === null
                ? null
                : (
                    result.totalDistanceMeters / 1000
                ).toFixed(2),

        estimatedTimeMinutes:
            result.totalTravelTimeSeconds === null
                ? null
                : (
                    result.totalTravelTimeSeconds / 60
                ).toFixed(2)
    });

    if (result.success) {
        // console.log("\nFirst 10 route nodes:");
        console.log(result.nodes);

        // console.log("\nLast 10 route nodes:");
        // console.log(result.nodes.slice(-10));
    } else {
        console.log("\nNo valid route was found.");
    }
}

main().catch(error => {
    console.error("Bengaluru routing test failed:", error);
    process.exitCode = 1;
});
