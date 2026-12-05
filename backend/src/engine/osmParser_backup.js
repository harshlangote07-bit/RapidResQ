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



function buildTurnRestrictions(relations) {
    const restrictions = [];
    const unsupportedRelationDetails = [];

    const unsupportedReasons = {
        missingRestrictionTag: 0,
        missingFromMember: 0,
        missingToMember: 0,
        invalidFromMemberType: 0,
        invalidToMemberType: 0,
        missingViaMember: 0,
        multipleViaMembers: 0,
        viaWayRestriction: 0,
        unsupportedViaType: 0
    };

    function markUnsupported(relation, reason) {
        unsupportedReasons[reason]++;

        unsupportedRelationDetails.push({
            relationId: relation.id,
            reason,
            tags: { ...relation.tags },
            members: relation.members.map(member => ({
                type: member.type,
                ref: member.ref,
                role: member.role
            }))
        });
    }

    for (const relation of relations) {
        const from = relation.members.find(
            member => member.role === "from"
        );

        const to = relation.members.find(
            member => member.role === "to"
        );

        const via = relation.members.filter(
            member => member.role === "via"
        );

        const restriction = relation.tags.restriction;

        if (!restriction) {
            markUnsupported(relation, "missingRestrictionTag");
            continue;
        }

        if (!from) {
            markUnsupported(relation, "missingFromMember");
            continue;
        }

        if (!to) {
            markUnsupported(relation, "missingToMember");
            continue;
        }

        if (from.type !== "way") {
            markUnsupported(relation, "invalidFromMemberType");
            continue;
        }

        if (to.type !== "way") {
            markUnsupported(relation, "invalidToMemberType");
            continue;
        }

        if (via.length === 0) {
            markUnsupported(relation, "missingViaMember");
            continue;
        }

        if (via.length > 1) {
            markUnsupported(relation, "multipleViaMembers");
            continue;
        }

        if (via[0].type === "way") {
            markUnsupported(relation, "viaWayRestriction");
            continue;
        }

        if (via[0].type !== "node") {
            markUnsupported(relation, "unsupportedViaType");
            continue;
        }

        // Existing supported restriction handling remains unchanged.
        restrictions.push({
            relationId: relation.id,
            fromWayId: from.ref,
            viaNodeId: via[0].ref,
            toWayId: to.ref,
            restriction,
            except: relation.tags.except ?? null
        });
    }

    const unsupported = Object.values(unsupportedReasons)
        .reduce((total, count) => total + count, 0);

    return {
        restrictions,
        unsupported,
        unsupportedReasons,
        unsupportedRelationDetails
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

                let skippedMissingCoordinates = 0;
                let skippedZeroLengthSegments = 0;
                let skippedInvalidSegments = 0;

                for (const way of ways) {
                    const direction = getOneWayDirection(way.tags);
                    const ambulanceAccess = getAmbulanceAccess(way.tags);
                    const maxSpeedKph = parseMaxSpeed(way.tags.maxspeed);
                    const laneCount = parseLaneCount(way.tags.lanes);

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

                            } catch {
                                skippedInvalidSegments++;
                            }
                        }
                    }
                }

                // Process turn restrictions.
                const {
                    restrictions,
                    unsupported,
                    unsupportedReasons,
                    unsupportedRelationDetails
                } = buildTurnRestrictions(relations);

                // Mark parsing as complete before resolving.
                finished = true;

                resolve({
                    network,
                    edgeToOsmWay,

                    // Keep the existing property name used by A*.
                    turnRestrictions: restrictions,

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