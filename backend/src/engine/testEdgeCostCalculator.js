
import { calculateEdgeCost } from "./edgeCostCalculator.js";

const NOW = Date.parse("2026-11-14T10:00:00Z");

const baseEdge = {
    id: "ROAD_1",
    fromNode: "A",
    toNode: "B",
    lengthMeters: 250,
    roadClass: "primary",
    maxSpeedKph: 40,
    ambulanceAccess: "allowed",
    traffic: null,
    incidents: []
};

const scenarios = [
    {
        name: "Fresh live traffic",
        edge: {
            ...baseEdge,
            traffic: {
                currentSpeedKph: 10,
                observedAt: new Date(NOW - 30000).toISOString()
            }
        },
        expectedAvailability: "AVAILABLE",
        expectedTime: 90
    },

    {
        name: "Stale traffic - fallback speed",
        edge: {
            ...baseEdge,
            traffic: {
                currentSpeedKph: 10,
                observedAt: new Date(NOW - 180000).toISOString()
            }
        },
        expectedAvailability: "AVAILABLE",
        expectedTime: 30
    },

    {
        name: "No traffic - fallback speed",
        edge: baseEdge,
        expectedAvailability: "AVAILABLE",
        expectedTime: 30
    },

    {
        name: "Confirmed complete closure",
        edge: {
            ...baseEdge,
            incidents: [{
                type: "roadworks",
                effect: "full_closure",
                affectedDirection: "this_edge",
                verificationStatus: "confirmed",
                sourceType: "authority",
                isActive: true
            }]
        },
        expectedAvailability: "BLOCKED",
        expectedTime: null
    },

    {
        name: "Unverified closure report",
        edge: {
            ...baseEdge,
            incidents: [{
                type: "accident",
                effect: "full_closure",
                affectedDirection: "this_edge",
                verificationStatus: "unverified",
                sourceType: "crowdsourced",
                isActive: true
            }]
        },
        expectedAvailability: "AVAILABLE",
        expectedTime: 30
    },

    {
        name: "Closure affecting opposite direction",
        edge: {
            ...baseEdge,
            incidents: [{
                type: "roadworks",
                effect: "full_closure",
                affectedDirection: "opposite_edge",
                verificationStatus: "confirmed",
                sourceType: "authority",
                isActive: true
            }]
        },
        expectedAvailability: "AVAILABLE",
        expectedTime: 30
    },

    {
        name: "Partial closure with observed traffic",
        edge: {
            ...baseEdge,
            traffic: {
                currentSpeedKph: 5,
                observedAt: new Date(NOW - 30000).toISOString()
            },
            incidents: [{
                type: "roadworks",
                effect: "partial_closure",
                affectedDirection: "this_edge",
                verificationStatus: "confirmed",
                sourceType: "authority",
                isActive: true
            }]
        },
        expectedAvailability: "AVAILABLE",
        expectedTime: 180
    },

    {
        name: "Ambulance access denied",
        edge: {
            ...baseEdge,
            ambulanceAccess: "denied"
        },
        expectedAvailability: "BLOCKED",
        expectedTime: null
    },

    {
        name: "Historical speed fallback",
        edge: baseEdge,
        historicalSpeed: {
            speedKph: 20,
            isValidForCurrentPeriod: true
        },
        expectedAvailability: "AVAILABLE",
        expectedTime: 45
    },

    {
        name: "Unknown road classification",
        edge: {
            ...baseEdge,
            roadClass: "unknown_road"
        },
        expectedAvailability: "UNKNOWN",
        expectedTime: null
    }
];

let passed = 0;

for (const scenario of scenarios) {
    const result = calculateEdgeCost(scenario.edge, {
        now: NOW,
        historicalSpeed: scenario.historicalSpeed || null
    });

    const availabilityCorrect =
        result.availability === scenario.expectedAvailability;

    const timeCorrect =
        result.travelTimeSeconds === scenario.expectedTime;

    const success = availabilityCorrect && timeCorrect;

    if (success) {
        passed++;
    }

    console.log(
        `${success ? "PASS" : "FAIL"}: ${scenario.name}`
    );

    if (!success) {
        console.log("Expected:", {
            availability: scenario.expectedAvailability,
            time: scenario.expectedTime
        });

        console.log("Received:", {
            availability: result.availability,
            time: result.travelTimeSeconds,
            reason: result.reason
        });
    }
}

console.log(`\nResults: ${passed}/${scenarios.length} tests passed.`);
