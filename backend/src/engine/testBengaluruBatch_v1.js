
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseOsmFile } from "./osmParser.js";
import { findRoute } from "./aStarRouter.js";
import { calculateEdgeCost } from "./edgeCostCalculator.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const FILE_PATH = path.resolve(
    __dirname,
    "../../data/osm/processed/bengaluru_roads.osm"
);

const OUTPUT_DIR = path.resolve(
    __dirname,
    "../../data/osm/validation"
);

const TARGET_TOTAL = 160;
const MAX_ATTEMPTS = 1200;
const MAX_SNAP_DISTANCE_METERS = 0;

const DISTANCE_BINS = [
    { name: "1-2 km", min: 1000, max: 2000, target: 25 },
    { name: "2-5 km", min: 2000, max: 5000, target: 35 },
    { name: "5-8 km", min: 5000, max: 8000, target: 35 },
    { name: "8-12 km", min: 8000, max: 12000, target: 35 },
    { name: "12-16 km", min: 12000, max: 16000, target: 30 }
];

const routingNow = Date.now();

function radians(value) {
    return value * Math.PI / 180;
}

function haversine(a, b) {
    const lat1 = radians(a.latitude);
    const lat2 = radians(b.latitude);

    const dLat = lat2 - lat1;
    const dLon = radians(b.longitude - a.longitude);

    const h =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(lat1) *
        Math.cos(lat2) *
        Math.sin(dLon / 2) ** 2;

    return 6371000 * 2 * Math.atan2(
        Math.sqrt(h),
        Math.sqrt(1 - h)
    );
}

// Deterministic random generator.
let seed = 20261115;

function random() {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
}

function randomItem(array) {
    return array[Math.floor(random() * array.length)];
}

function escapeCsv(value) {
    const text = String(value ?? "");
    return `"${text.replaceAll('"', '""')}"`;
}

function routeCoordinates(edges) {
    const coordinates = [];

    for (const edge of edges) {
        for (const point of edge.geometry) {
            const previous = coordinates.at(-1);

            if (
                !previous ||
                previous[0] !== point[0] ||
                previous[1] !== point[1]
            ) {
                coordinates.push(point);
            }
        }
    }

    return coordinates;
}

function getBin(distance) {
    return DISTANCE_BINS.find(
        bin => distance >= bin.min && distance < bin.max
    );
}

function buildRouteDetails(test, result, edgeToOsmWay) {
    const edges = result.edges.map(edge => {
        const cost = calculateEdgeCost(edge, {
            now: routingNow
        });

        return {
            edgeId: edge.id,
            fromNode: edge.fromNode,
            toNode: edge.toNode,
            osmWayId: edgeToOsmWay.get(edge.id) ?? null,
            roadName: edge.roadName,
            roadClass: edge.roadClass,
            lengthMeters: edge.lengthMeters,
            estimatedTimeSeconds:
                cost?.travelTimeSeconds ??
                cost?.costSeconds ??
                null,
            speedSource: cost?.speedSource ?? null,
            availability: cost?.availability ?? null,
            geometry: edge.geometry
        };
    });

    return {
        testId: test.testId,
        distanceCategory: test.bin.name,

        start: test.start,
        destination: test.destination,

        success: result.success,
        distanceKm: result.totalDistanceMeters / 1000,
        estimatedTimeMinutes:
            result.totalTravelTimeSeconds / 60,

        exploredStates: result.exploredStates,

        nodes: result.nodes,
        edges
    };
}

function saveResults(results, failed, attempts) {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });

    const csvHeader = [
        "testId",
        "distanceCategory",
        "startNode",
        "startLatitude",
        "startLongitude",
        "destinationNode",
        "destinationLatitude",
        "destinationLongitude",
        "distanceKm",
        "estimatedTimeMinutes",
        "nodeCount",
        "edgeCount",
        "exploredStates",
        "routeNodeIds",
        "routeOsmWayIds"
    ];

    const csvRows = results.map(route => [
        route.testId,
        route.distanceCategory,
        route.start.nodeId,
        route.start.latitude,
        route.start.longitude,
        route.destination.nodeId,
        route.destination.latitude,
        route.destination.longitude,
        route.distanceKm.toFixed(3),
        route.estimatedTimeMinutes.toFixed(2),
        route.nodes.length,
        route.edges.length,
        route.exploredStates,
        route.nodes.join(" -> "),
        route.edges.map(edge => edge.osmWayId).join(" -> ")
    ].map(escapeCsv).join(","));

    fs.writeFileSync(
        path.join(OUTPUT_DIR, "results.csv"),
        [csvHeader.join(","), ...csvRows].join("\n")
    );

    fs.writeFileSync(
        path.join(OUTPUT_DIR, "route-details.json"),
        JSON.stringify(results, null, 2)
    );

    const features = results.map(route => ({
        type: "Feature",
        properties: {
            testId: route.testId,
            distanceCategory: route.distanceCategory,
            distanceKm: route.distanceKm,
            estimatedTimeMinutes: route.estimatedTimeMinutes,
            startNode: route.start.nodeId,
            destinationNode: route.destination.nodeId
        },
        geometry: {
            type: "LineString",
            coordinates: routeCoordinates(route.edges)
        }
    }));

    fs.writeFileSync(
        path.join(OUTPUT_DIR, "routes.geojson"),
        JSON.stringify({
            type: "FeatureCollection",
            features
        })
    );

    const summary = {
        target: TARGET_TOTAL,
        generated: results.length,
        failedAttempts: failed.length,
        attempts,
        generatedAt: new Date().toISOString(),

        distanceCategories: DISTANCE_BINS.map(bin => ({
            category: bin.name,
            target: bin.target,
            actual: results.filter(
                route => route.distanceCategory === bin.name
            ).length
        })),

        failures: failed
    };

    fs.writeFileSync(
        path.join(OUTPUT_DIR, "summary.json"),
        JSON.stringify(summary, null, 2)
    );
}

async function main() {
    console.log("\n========================================");
    console.log(" RAPIDRESQ - BENGALURU ROUTE VALIDATION");
    console.log("========================================\n");

    console.log("Loading Bengaluru OSM graph...");

    const parsed = await parseOsmFile(FILE_PATH);
    const network = parsed.network;

    console.log("Graph loaded:", network.getStatistics());

    console.log(
        "Via-node restrictions:",
        parsed.turnRestrictions.length
    );

    console.log(
        "Generalized restrictions:",
        parsed.normalizedTurnRestrictions.length
    );

    // Use actual graph nodes with outgoing road connections.
    const candidates = [...network.nodes.values()].filter(
        node => network.getOutgoingEdges(node.id).length > 0
    );

    console.log("Candidate road nodes:", candidates.length);

    const results = [];
    const failures = [];
    const usedPairs = new Set();

    let attempts = 0;

    while (
        results.length < TARGET_TOTAL &&
        attempts < MAX_ATTEMPTS
    ) {
        attempts++;

        const pendingBins = DISTANCE_BINS.filter(
            bin => results.filter(
                route => route.distanceCategory === bin.name
            ).length < bin.target
        );

        if (pendingBins.length === 0) break;

        const bin = randomItem(pendingBins);

        const start = randomItem(candidates);
        const destination = randomItem(candidates);

        if (start.id === destination.id) continue;

        const straightDistance = haversine(start, destination);

        // Approximate road distance is usually greater than
        // straight-line distance. Final classification uses A* distance.
        if (
            straightDistance < bin.min / 1.9 ||
            straightDistance > bin.max / 1.05
        ) {
            continue;
        }

        const pairKey = `${start.id}:${destination.id}`;

        if (usedPairs.has(pairKey)) continue;

        usedPairs.add(pairKey);

        console.log(
            `\nAttempt ${attempts}/${MAX_ATTEMPTS}:`,
            `${bin.name} candidate`,
            `${start.id} -> ${destination.id}`
        );

        const result = findRoute({
            network,
            startNodeId: start.id,
            destinationNodeId: destination.id,

            edgeToOsmWay: parsed.edgeToOsmWay,

            turnRestrictions: parsed.turnRestrictions,
            normalizedTurnRestrictions:
                parsed.normalizedTurnRestrictions,

            getEdgeCost: edge => calculateEdgeCost(edge, {
                now: routingNow
            }),

            maxHeuristicSpeedKph: 60
        });

        if (!result.success) {
            failures.push({
                startNode: start.id,
                destinationNode: destination.id,
                reason: result.message ?? "No route found"
            });

            continue;
        }

        const actualDistance = result.totalDistanceMeters;
        const actualBin = getBin(actualDistance);

        if (!actualBin) continue;

        const existingCount = results.filter(
            route => route.distanceCategory === actualBin.name
        ).length;

        if (existingCount >= actualBin.target) continue;

        const testId = `BLR_${String(results.length + 1).padStart(3, "0")}`;

        const test = {
            testId,
            bin: actualBin,

            start: {
                nodeId: start.id,
                latitude: start.latitude,
                longitude: start.longitude
            },

            destination: {
                nodeId: destination.id,
                latitude: destination.latitude,
                longitude: destination.longitude
            }
        };

        const route = buildRouteDetails(
            test,
            result,
            parsed.edgeToOsmWay
        );

        results.push(route);

        console.log("\n========== ROUTE RESULT ==========");

        console.log("Test:", testId);
        console.log("Category:", route.distanceCategory);

        console.log(
            "Start:",
            `${start.latitude}, ${start.longitude}`,
            `Node: ${start.id}`
        );

        console.log(
            "Destination:",
            `${destination.latitude}, ${destination.longitude}`,
            `Node: ${destination.id}`
        );

        console.log("Distance:", route.distanceKm.toFixed(2), "km");

        console.log(
            "Estimated time:",
            route.estimatedTimeMinutes.toFixed(2),
            "minutes"
        );

        console.log("Nodes:", route.nodes.length);
        console.log("Edges:", route.edges.length);

        console.log("\nActual node path:");
        console.log(route.nodes.join(" -> "));

        console.log("\nOSM way path:");
        console.log(route.edges.map(edge => edge.osmWayId).join(" -> "));

        console.log("\nRoad sequence:");
        console.log(
            route.edges.map(edge =>
                edge.roadName || edge.roadClass
            ).join(" -> ")
        );

        // Save progress after every successful route.
        saveResults(results, failures, attempts);

        console.log(
            `\nProgress: ${results.length}/${TARGET_TOTAL}`
        );
    }

    saveResults(results, failures, attempts);

    console.log("\n========================================");
    console.log(" BATCH ROUTING COMPLETE");
    console.log("========================================");

    console.table(DISTANCE_BINS.map(bin => ({
        category: bin.name,
        target: bin.target,
        generated: results.filter(
            route => route.distanceCategory === bin.name
        ).length
    })));

    console.log("Total generated:", results.length);
    console.log("Attempts:", attempts);
    console.log("Failed routes:", failures.length);
    console.log("Output directory:", OUTPUT_DIR);

    if (results.length < TARGET_TOTAL) {
        console.warn(
            `Only ${results.length}/${TARGET_TOTAL} routes generated. ` +
            "Increase MAX_ATTEMPTS or adjust candidate selection."
        );
    }
}

main().catch(error => {
    console.error("Batch routing failed:", error);
    process.exitCode = 1;
});
