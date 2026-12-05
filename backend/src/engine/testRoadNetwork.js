
import { RoadNetwork } from "./roadNetwork.js";

const network = new RoadNetwork();

network.addNode({
    id: "A",
    longitude: 77.5680,
    latitude: 12.9410
});

network.addNode({
    id: "B",
    longitude: 77.5700,
    latitude: 12.9420
});

network.addDirectedEdge({
    id: "ROAD_1",
    fromNode: "A",
    toNode: "B",
    lengthMeters: 250,
    geometry: [
        [77.5680, 12.9410],
        [77.5700, 12.9420]
    ],
    roadClass: "primary",
    maxSpeedKph: 40,
    ambulanceAccess: "allowed"
});

console.log("Network statistics:", network.getStatistics());

console.log(
    "Outgoing edges from A:",
    network.getOutgoingEdges("A")
);
