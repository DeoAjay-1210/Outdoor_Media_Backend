const mongoose = require("mongoose");
const { nowIST } = require("../../../utils/updatedAt");

const gpsSchema = new mongoose.Schema(
  {
    latitude: { type: Number, default: 0 },
    longitude: { type: Number, default: 0 },
    accuracy: { type: Number, default: 0 },
    capturedAt: { type: Date, default: null },
  },
  { _id: false }
);

const overlaySchema = new mongoose.Schema(
  {
    x: { type: Number, default: 20 },
    y: { type: Number, default: 20 },
    width: { type: Number, default: 200 },
    height: { type: Number, default: 300 },
  },
  { _id: false }
);

const recceSiteSchema = new mongoose.Schema(
  {
    siteName: { type: String, required: true },
    state: { type: String, required: true },
    city: { type: String, required: true },
    taluk: { type: String, default: "" },
    address: { type: String, required: true },
    landmark: { type: String, default: "" },
    gps: { type: gpsSchema, default: () => ({}) },
    boardType: {
      type: String,
      enum: ["Unipole", "Hoarding", "Wall Hoarding", "Wall Graphic", "Digital Hoarding", "Pole Kiosk"],
      required: true,
    },
    light: {
      type: String,
      enum: ["Front Light", "Non Light", "Back Light"],
      required: true,
    },
    widthFt: { type: Number, required: true, min: 0 },
    heightFt: { type: Number, required: true, min: 0 },
    areaSqFt: { type: Number, required: true, min: 0 },
    frontViewUrl: { type: String, required: true },
    additionalImageUrls: [{ type: String }],
    overlayConfig: { type: overlaySchema, default: () => ({}) },
    remarks: { type: String, default: "" },
  },
  { _id: true }
);

module.exports = recceSiteSchema;
