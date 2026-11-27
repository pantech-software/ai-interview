import { Schema, model } from 'mongoose';

const SystemSettingSchema = new Schema(
  {
    key: { type: String, required: true },
    value: { type: Schema.Types.Mixed, required: true },
    description: { type: String, default: '' },
  },
  { timestamps: true, collection: 'system_settings' },
);
SystemSettingSchema.index({ key: 1 }, { unique: true });

export const SystemSetting = model('SystemSetting', SystemSettingSchema);
